/**
 * Defender diagnostics (read-only analysis, no bot logic): the DEFENDER side of each starter-kit scenario played by
 * Heuristic 1 (`heuristic`, R1) and by Heuristic 2 (`heuristic2`), each against two attackers (R1 and Heuristic 2), on
 * the same seeds `d0..d<SEEDS-1>` and seatings, grid LOS. One JSONL line per game with continuous measures the win
 * rate hides (casualties dealt / taken, CVP, fire volume per phase, fire phases ended while a fire was legal, moves,
 * goal hexes held, Close Combat, the H2 diagnostic counters). Run from `packages/bots`, always in the background:
 *   rm -f eval/out/defender-diag.jsonl
 *   SHARD=0/4 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/defender-diag.eval.ts   # ... SHARD=3/4
 *   REPORT=1  ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/defender-diag.eval.ts
 *   TRACE=sk-s7:d0:r1 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/defender-diag.eval.ts
 *
 * Env (defaults in brackets):
 *   SCEN        `all` (the starter-kit PLAYABLE_SCENARIOS, as in acceptance.eval.ts) or a comma list of ids   [all]
 *   SEEDS       games per (scenario, defender, attacker)                                                   [5]
 *   SHARD       `k/n`: this process plays the games whose running index i has i % n == k                  [0/1]
 *   OUT         JSONL path (truncated at start unless SHARD has n > 1)                                     [eval/out/defender-diag.jsonl]
 *   REPORT      `1`: reads OUT and writes the markdown tables to REPORT_OUT                                 [eval/out/defender-diag.md]
 *   EXCLUDE     scenario ids left out of the aggregates (still listed per scenario)                       [sk-s36]
 *   DEFS        which defenders play (comma list of h1,h2)                                                  [h1,h2]
 *   H2_OVER     JSON of Heuristic2Params overrides applied to the H2 DEFENDER only (sensitivity runs; never to the
 *               attacker), e.g. '{"fireEndBelow":0.15}'. Output goes to OUT: use another path than the baseline's.   [{}]
 *   TRACE       `scen:seed:att` (att `r1` | `h2`): plays that game once with each defender and writes one JSONL line per
 *               defender decision to eval/out/trace-<scen>-<seed>-<att>-<def>.jsonl (H2: plan posture / roles, every
 *               legal fire with its `scoreFire2`, relevance and outcome).
 * Deterministic: the bots draw only from the harness's per-(game, side) RNG; the measures read the real states.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { it } from 'vitest';
import { PLAYABLE_SCENARIOS, newGame, scenarioById, scenariosOfRuleset } from '@asl/content';
import type { Action, Engine, GameState, PieceId, QueryEnv, SideId } from '@asl/engine';
import {
  casualtyVp,
  exitVp,
  hexOfLoc,
  isBroken,
  isPinned,
  locOf,
  observeVictory,
  statics,
} from '@asl/rules';
import type { FireDeclaration, ScenarioDef, VictoryObservation } from '@asl/rules';
import {
  DEFAULT_PARAMS,
  DEFAULT_PARAMS2,
  heuristicBot,
  isEndAction,
  makeHeuristic2Bot,
} from '../src';
import type { BotRuntime, Heuristic2Params } from '../src';
import { scoreFireAction } from '../src/heuristic/fireScore';
import { fireDiagnostics, outcomeVector, relevance, scoreFire2 } from '../src/heuristic2/fire';
import { policyDiagnostics } from '../src/heuristic2/policy';
import type { TurnPlan } from '../src/heuristic2/plan';
import type { H2Context } from '../src/heuristic2/context';
import { newMemory } from '../src/heuristic2/context';
import { attackerOf, playMatch } from '../test/harness';
import type { DecisionEvent } from '../test/harness';

const env = (name: string, def: string): string => process.env[name] || def;
const SCEN = env('SCEN', 'all');
const SEEDS = Number(env('SEEDS', '5'));
const [SHARD_K, SHARD_N] = env('SHARD', '0/1').split('/').map(Number) as [number, number];
const OUT = env('OUT', 'eval/out/defender-diag.jsonl');
const REPORT = !!process.env.REPORT;
const REPORT_OUT = env('REPORT_OUT', 'eval/out/defender-diag.md');
const EXCLUDE = new Set(env('EXCLUDE', 'sk-s36').split(',').filter(Boolean));
const TRACE = process.env.TRACE ?? '';
const DEFS = env('DEFS', 'h1,h2').split(',') as BotKey[];
const H2_OVER = JSON.parse(env('H2_OVER', '{}')) as Partial<Heuristic2Params>;

type BotKey = 'h1' | 'h2';
const botOf = (
  k: BotKey,
  hooks: Parameters<typeof makeHeuristic2Bot>[1] = {},
  over: Partial<Heuristic2Params> = {},
): BotRuntime => (k === 'h1' ? heuristicBot : makeHeuristic2Bot(over, hooks));

/** Fire actions of any phase (the ones a fire phase / Defensive First Fire offers). */
const FIRE_TYPES: ReadonlySet<string> = new Set([
  'fire',
  'defFire',
  'fire.ordnance',
  'defFire.ordnance',
  'fire.pf',
  'defFire.pf',
  'reactionFire',
]);
/** Fire actions with an infantry declaration (outcome computable). */
const DECL_TYPES: ReadonlySet<string> = new Set(['fire', 'defFire']);
const UNIT_KINDS: ReadonlySet<string> = new Set(['squad', 'hs', 'crew', 'leader', 'vehicle']);

/** Phase bucket of a decision from the side's point of view. */
type Bucket = 'PFPh' | 'MPh' | 'DFPh' | 'AFPh' | 'other';
const BUCKETS: readonly Bucket[] = ['PFPh', 'MPh', 'DFPh', 'AFPh', 'other'];
function bucketOf(view: GameState): Bucket {
  return (['PFPh', 'MPh', 'DFPh', 'AFPh'] as string[]).includes(view.phase)
    ? (view.phase as Bucket)
    : 'other';
}
const zeroBuckets = (): Record<Bucket, number> => ({ PFPh: 0, MPh: 0, DFPh: 0, AFPh: 0, other: 0 });

export interface DiagRecord {
  scenarioId: string;
  seed: string;
  def: BotKey;
  att: BotKey;
  defSide: SideId;
  attSide: SideId;
  winner: SideId | null;
  defWin: boolean;
  reason: string | null;
  capped: boolean;
  finalTurn: number;
  steps: number;
  /** Units (personnel + vehicles) at the start, per side. */
  ownUnits0: number;
  enemyUnits0: number;
  /** Eliminated (or wrecked) by the end. */
  ownElim: number;
  enemyElim: number;
  /** Times a unit became broken during the game. */
  ownBreaks: number;
  enemyBreaks: number;
  /** Broken at the end. */
  ownBrokenEnd: number;
  enemyBrokenEnd: number;
  /** Casualty VP lost (rules ledger). */
  ownCvpLost: number;
  enemyCvpLost: number;
  /** Fire actions of the defender, per phase bucket (MPh = Defensive First Fire, DFPh = Final Fire). */
  fires: Record<Bucket, number>;
  /** Decisions of the defender with at least one legal fire action, per bucket. */
  fireOpps: Record<Bucket, number>;
  /** ... of which it chose an end action (`endPhase` / `defPass` / `move.end`). */
  endWithFire: Record<Bucket, number>;
  /** ... of which the best legal infantry fire had an H2 outcome value (brk + .5 pin + 1.2 elim) >= 0.25. */
  endWithGoodFire: Record<Bucket, number>;
  /** Sum over those end decisions of the best legal outcome value (H2 scale) and R1 severity (0..5). */
  endBestValueSum: number;
  endBestSevSum: number;
  /** Sum of the outcome value of the infantry fires the defender took (H2 scale) and their count. */
  firedValueSum: number;
  firedValueN: number;
  moveStarts: number;
  moveSteps: number;
  nonEnd: number;
  actions: number;
  /** Exit VP scored by each side (rules ledger); own VP = enemyCvpLost + ownExitVp, enemy VP = ownCvpLost + enemyExitVp. */
  ownExitVp: number;
  enemyExitVp: number;
  /**
   * Goal hexes = hexes of the attacker's non-exit victory targets (VictoryObservation). At the end: how many hold a defender unit and
   * no attacker unit (`goalHeld`), how many hold an attacker unit (`goalAttIn`), and the total (`goalTotal`).
   */
  goalHeld: number;
  goalAttIn: number;
  goalTotal: number;
  /** `cc.declare` with attacks by the defender; `advance` actions; advances into a hex holding an enemy unit. */
  ccDeclared: number;
  advances: number;
  advancesIntoEnemy: number;
  /** Deltas of the H2 module counters over this game (both sides when both are H2). */
  outcomeThrows: number;
  dispatchErrors: number;
}

function isUnit(e: QueryEnv, id: PieceId, s: GameState): boolean {
  const p = s.pieces[id];
  if (!p) return false;
  const d = statics(e).counters[p.defId];
  return !!d && UNIT_KINDS.has(d.kind);
}
const isGone = (s: GameState, id: PieceId): boolean => {
  const p = s.pieces[id];
  return !p || p.loc.kind === 'eliminated' || p.tags['wreck'] === true;
};

function walkObs(os: VictoryObservation[], f: (o: VictoryObservation) => void): void {
  for (const o of os) {
    f(o);
    walkObs(o.children, f);
  }
}

/** Highest H2 outcome value and R1 severity over the legal infantry fires (null when none is computable). */
function bestFire(
  e: QueryEnv,
  side: SideId,
  legal: Action[],
): { value: number; sev: number } | null {
  let value = -Infinity;
  let sev = -Infinity;
  for (const a of legal) {
    if (!DECL_TYPES.has(a.type)) continue;
    try {
      const o = outcomeVector(
        e,
        side,
        a.type as 'fire' | 'defFire',
        a.decl as FireDeclaration,
        DEFAULT_PARAMS2,
      );
      value = Math.max(
        value,
        o.brk * DEFAULT_PARAMS2.wBreak +
          o.pin * DEFAULT_PARAMS2.wPin +
          o.elim * DEFAULT_PARAMS2.wKill,
      );
    } catch {
      // not computable
    }
    try {
      const s = scoreFireAction(e, side, a, DEFAULT_PARAMS);
      if (s !== null) sev = Math.max(sev, s / DEFAULT_PARAMS.wFire);
    } catch {
      // not computable
    }
  }
  return Number.isFinite(value) || Number.isFinite(sev)
    ? { value: Math.max(0, value), sev: Math.max(0, sev) }
    : null;
}

async function playDiag(
  sc: ScenarioDef,
  seed: string,
  def: BotKey,
  att: BotKey,
  onDef?: (ev: DecisionEvent, e: QueryEnv) => void,
  hooks = {},
): Promise<DiagRecord> {
  const attSide = attackerOf(sc);
  const defSide = sc.sides.map((s) => s.side).find((s) => s !== attSide)!;
  const { engine } = newGame(sc, seed, { los: 'grid' }) as { engine: Engine };
  const fires = zeroBuckets();
  const fireOpps = zeroBuckets();
  const endWithFire = zeroBuckets();
  const endWithGoodFire = zeroBuckets();
  let endBestValueSum = 0;
  let endBestSevSum = 0;
  let firedValueSum = 0;
  let firedValueN = 0;
  let moveStarts = 0;
  let moveSteps = 0;
  let ccDeclared = 0;
  let advances = 0;
  let advancesIntoEnemy = 0;
  const breaks: Record<SideId, number> = { [defSide]: 0, [attSide]: 0 };
  const broken = new Set<PieceId>();
  let units0: Record<SideId, PieceId[]> | null = null;
  let last: DecisionEvent | null = null;
  const ot0 = fireDiagnostics.outcomeThrows;
  const de0 = policyDiagnostics.dispatchErrors;

  const onDecision = (ev: DecisionEvent): void => {
    const real = ev.real;
    const re = engine.env(real);
    if (units0 === null) {
      units0 = { [defSide]: [], [attSide]: [] };
      for (const id of Object.keys(real.pieces).sort()) {
        const p = real.pieces[id]!;
        if (isUnit(re, id, real) && units0[p.side]) units0[p.side]!.push(id);
      }
    }
    for (const id of Object.keys(real.pieces)) {
      const p = real.pieces[id]!;
      const b = isBroken(p) && p.loc.kind !== 'eliminated';
      if (b && !broken.has(id)) {
        broken.add(id);
        if (breaks[p.side] !== undefined && isUnit(re, id, real)) breaks[p.side]!++;
      } else if (!b) broken.delete(id);
    }
    last = ev;
    if (ev.side !== defSide) return;
    const ve = engine.env(ev.view);
    onDef?.(ev, ve);
    const a = ev.action;
    const bk = bucketOf(ev.view);
    const hasFire = ev.legal.some((x) => FIRE_TYPES.has(x.type));
    if (FIRE_TYPES.has(a.type)) {
      fires[bk]++;
      if (DECL_TYPES.has(a.type)) {
        try {
          const o = outcomeVector(
            ve,
            defSide,
            a.type as 'fire' | 'defFire',
            a.decl as FireDeclaration,
            DEFAULT_PARAMS2,
          );
          firedValueSum +=
            o.brk * DEFAULT_PARAMS2.wBreak +
            o.pin * DEFAULT_PARAMS2.wPin +
            o.elim * DEFAULT_PARAMS2.wKill;
          firedValueN++;
        } catch {
          // not computable
        }
      }
    }
    if (hasFire) {
      fireOpps[bk]++;
      if (isEndAction(a)) {
        endWithFire[bk]++;
        const b = bestFire(ve, defSide, ev.legal);
        if (b) {
          endBestValueSum += b.value;
          endBestSevSum += b.sev;
          if (b.value >= 0.25) endWithGoodFire[bk]++;
        }
      }
    }
    if (a.type === 'move.start' || a.type === 'vmove.start') moveStarts++;
    if (a.type === 'move.step') moveSteps++;
    if (a.type === 'cc.declare' && Array.isArray(a.attacks) && a.attacks.length > 0) ccDeclared++;
    if (a.type === 'advance') {
      advances++;
      const to = typeof a.to === 'string' ? hexOfLoc(a.to) : null;
      if (
        to &&
        Object.values(real.pieces).some(
          (p) =>
            p.side === attSide &&
            p.loc.kind === 'hex' &&
            p.loc.hex === to &&
            isUnit(re, p.id, real),
        )
      )
        advancesIntoEnemy++;
    }
  };

  const bots: Record<SideId, BotRuntime> = {
    [defSide]: botOf(def, hooks, H2_OVER),
    [attSide]: botOf(att),
  };
  const rec = await playMatch({ scenario: sc, seed, bots, los: 'grid', onDecision });
  const lastEv = last as DecisionEvent | null;
  if (!lastEv || !units0) throw new Error(`${sc.id} ${seed}: no decisions`);
  const final = engine.submit(lastEv.real, lastEv.action).state;
  if ((final.result?.winner ?? null) !== rec.winner && !rec.capped)
    throw new Error(`${sc.id} ${seed}: replayed final state disagrees with the match`);
  const fe = engine.env(final);
  const u0 = units0 as Record<SideId, PieceId[]>;
  const elim = (side: SideId) => u0[side]!.filter((id) => isGone(final, id)).length;
  const brokenEnd = (side: SideId) =>
    u0[side]!.filter((id) => !isGone(final, id) && isBroken(final.pieces[id]!)).length;
  let goalHeld = 0;
  let goalAttIn = 0;
  let goalTotal = 0;
  try {
    const goal = new Set<string>();
    walkObs(observeVictory(fe), (o) => {
      if (o.side !== attSide) return;
      for (const t of o.targets) if (t.id !== 'exit') for (const h of t.hexes) goal.add(h);
    });
    const at = (side: SideId, h: string): boolean =>
      Object.values(final.pieces).some(
        (p) =>
          p.side === side && p.loc.kind === 'hex' && p.loc.hex === h && isUnit(fe, p.id, final),
      );
    for (const h of [...goal].sort()) {
      goalTotal++;
      const d = at(defSide, h);
      const a = at(attSide, h);
      if (d && !a) goalHeld++;
      if (a) goalAttIn++;
    }
  } catch {
    // scenario without observable targets
  }
  const st = rec.sides[defSide]!;
  return {
    scenarioId: sc.id,
    seed,
    def,
    att,
    defSide,
    attSide,
    winner: rec.winner,
    defWin: rec.winner === defSide,
    reason: rec.reason,
    capped: rec.capped,
    finalTurn: rec.finalTurn,
    steps: rec.steps,
    ownUnits0: u0[defSide]!.length,
    enemyUnits0: u0[attSide]!.length,
    ownElim: elim(defSide),
    enemyElim: elim(attSide),
    ownBreaks: breaks[defSide]!,
    enemyBreaks: breaks[attSide]!,
    ownBrokenEnd: brokenEnd(defSide),
    enemyBrokenEnd: brokenEnd(attSide),
    ownCvpLost: casualtyVp(fe, defSide),
    enemyCvpLost: casualtyVp(fe, attSide),
    fires,
    fireOpps,
    endWithFire,
    endWithGoodFire,
    endBestValueSum,
    endBestSevSum,
    firedValueSum,
    firedValueN,
    moveStarts,
    moveSteps,
    nonEnd: st.nonEndActions,
    actions: st.actions,
    ownExitVp: exitVp(fe, defSide),
    enemyExitVp: exitVp(fe, attSide),
    goalHeld,
    goalAttIn,
    goalTotal,
    ccDeclared,
    advances,
    advancesIntoEnemy,
    outcomeThrows: fireDiagnostics.outcomeThrows - ot0,
    dispatchErrors: policyDiagnostics.dispatchErrors - de0,
  };
}

const scenarios = (): ScenarioDef[] =>
  SCEN === 'all'
    ? scenariosOfRuleset('starter-kit', PLAYABLE_SCENARIOS)
    : SCEN.split(',').map((id) => {
        const sc = scenarioById(id.trim());
        if (!sc) throw new Error(`unknown scenario "${id}"`);
        return sc;
      });

it.skipIf(REPORT || !!TRACE)(
  'defender diagnostics',
  async () => {
    if (
      !Number.isInteger(SHARD_K) ||
      !Number.isInteger(SHARD_N) ||
      SHARD_N < 1 ||
      SHARD_K < 0 ||
      SHARD_K >= SHARD_N
    )
      throw new Error('SHARD must be k/n with 0 <= k < n');
    mkdirSync(dirname(OUT), { recursive: true });
    if (SHARD_N === 1) writeFileSync(OUT, '');
    let index = 0;
    for (const sc of scenarios()) {
      if (!sc.sides.some((s) => s.side !== attackerOf(sc))) continue;
      for (const att of ['h1', 'h2'] as BotKey[]) {
        for (let i = 0; i < SEEDS; i++) {
          for (const def of ['h1', 'h2'] as BotKey[]) {
            if (index++ % SHARD_N !== SHARD_K || !DEFS.includes(def)) continue;
            const seed = `d${i}`;
            try {
              appendFileSync(OUT, JSON.stringify(await playDiag(sc, seed, def, att)) + '\n');
            } catch (e) {
              appendFileSync(
                OUT,
                JSON.stringify({
                  scenarioId: sc.id,
                  seed,
                  def,
                  att,
                  error: String((e as Error).stack ?? e).slice(0, 600),
                }) + '\n',
              );
            }
          }
        }
      }
    }
  },
  86_400_000,
);

// ---------------------------------------------------------------- trace

it.skipIf(!TRACE)(
  'defender trace',
  async () => {
    const [scId, seed, att] = TRACE.split(':') as [string, string, BotKey];
    const sc = scenarioById(scId);
    if (!sc || !seed || (att !== 'h1' && att !== 'h2' && (att as string) !== 'r1'))
      throw new Error('TRACE must be scen:seed:r1|h2');
    const attKey: BotKey = (att as string) === 'r1' ? 'h1' : att;
    mkdirSync('eval/out', { recursive: true });
    for (const def of ['h1', 'h2'] as BotKey[]) {
      const path = `eval/out/trace-${scId}-${seed}-${attKey === 'h1' ? 'r1' : 'h2'}-${def}.jsonl`;
      writeFileSync(path, '');
      let plan: TurnPlan | null = null;
      const hooks = { onPlan: (p: TurnPlan) => (plan = p) };
      const onDef = (ev: DecisionEvent, e: QueryEnv): void => {
        const a = ev.action;
        const line: Record<string, unknown> = {
          step: ev.step,
          turn: ev.view.turn,
          phase: ev.view.phase,
          attacker: ev.view.attacker,
          action: summarise(e, a),
        };
        const fireLegal = ev.legal.filter((x) => FIRE_TYPES.has(x.type));
        if (def === 'h2' && plan) {
          const pl = plan as TurnPlan;
          line.posture = pl.posture;
          line.planKey = pl.key;
          line.oppRoots = pl.opponent.roots.map(
            (r) => `${r.vcKind}:${r.verb}${r.achieved ? ':ACHIEVED' : ''}`,
          );
          if (a.type === 'move.start' || FIRE_TYPES.has(a.type) || isEndAction(a)) {
            line.roles = pl.assignments.map(
              (x) =>
                `${x.stack.hex}:${x.role}${x.goalHex && x.goalHex !== x.stack.hex ? '->' + x.goalHex : ''}(${x.stack.fp})`,
            );
          }
          line.goalHexes = pl.goalHexes;
          if (fireLegal.length > 0) {
            const ctx: H2Context = {
              env: e,
              view: ev.view,
              side: ev.side,
              legal: ev.legal,
              rand: () => 0,
              p: DEFAULT_PARAMS2,
              mem: newMemory(),
              init: null as never,
              hooks: {},
            };
            const scored = fireLegal
              .map((x) => {
                let s: number | null = null;
                let rel: number | null = null;
                let val: number | null = null;
                try {
                  s = scoreFire2(ctx, pl, x);
                } catch {
                  s = null;
                }
                if (DECL_TYPES.has(x.type)) {
                  const decl = x.decl as FireDeclaration;
                  try {
                    const o = outcomeVector(
                      e,
                      ev.side,
                      x.type as 'fire' | 'defFire',
                      decl,
                      DEFAULT_PARAMS2,
                    );
                    val = o.brk + 0.5 * o.pin + 1.2 * o.elim;
                  } catch {
                    val = null;
                  }
                  try {
                    const tgt = Object.values(e.state.pieces).filter(
                      (p) =>
                        p.side !== ev.side &&
                        p.loc.kind === 'hex' &&
                        locOf(e.state, p) === decl.target,
                    );
                    rel = relevance(pl, hexOfLoc(decl.target), tgt, DEFAULT_PARAMS2, e);
                  } catch {
                    rel = null;
                  }
                }
                const firers = firerRoles(pl, x);
                let sev: number | null = null;
                try {
                  const r1 = scoreFireAction(e, ev.side, x, DEFAULT_PARAMS);
                  sev = r1 === null ? null : r1 / DEFAULT_PARAMS.wFire;
                } catch {
                  sev = null;
                }
                return { s, rel, val, sev, a: summarise(e, x), firers };
              })
              .sort((x, y) => (y.s ?? -1) - (x.s ?? -1));
            line.nFireLegal = fireLegal.length;
            line.topFires = scored.slice(0, 4);
          }
        } else if (fireLegal.length > 0) {
          line.nFireLegal = fireLegal.length;
          const b = bestFire(e, ev.side, ev.legal);
          if (b) line.bestFire = b;
          if (DECL_TYPES.has(a.type)) {
            try {
              const o = outcomeVector(
                e,
                ev.side,
                a.type as 'fire' | 'defFire',
                a.decl as FireDeclaration,
                DEFAULT_PARAMS2,
              );
              line.chosenVal = o.brk + 0.5 * o.pin + 1.2 * o.elim;
              line.chosenSev =
                (scoreFireAction(e, ev.side, a, DEFAULT_PARAMS) ?? 0) / DEFAULT_PARAMS.wFire;
            } catch {
              // not computable
            }
          }
        }
        appendFileSync(path, JSON.stringify(line) + '\n');
      };
      const rec = await playDiag(sc, seed, def, attKey, onDef, def === 'h2' ? hooks : {});
      appendFileSync(path, JSON.stringify({ summary: rec }) + '\n');
      console.log(path, JSON.stringify(rec));
    }
  },
  86_400_000,
);

function firerRoles(plan: TurnPlan, a: Action): string[] {
  const decl = a.decl as FireDeclaration | undefined;
  const ids = decl
    ? [...decl.units, ...(decl.directors ?? []), ...(decl.director ? [decl.director] : [])]
    : [];
  return ids.map((u) => `${u}:${plan.byUnit.get(u)?.role ?? '?'}`);
}

/** A short text form of an action for traces. */
function summarise(e: QueryEnv, a: Action): string {
  switch (a.type) {
    case 'fire':
    case 'defFire': {
      const d = a.decl as FireDeclaration;
      const tgt = Object.values(e.state.pieces)
        .filter(
          (p) =>
            p.loc.kind === 'hex' &&
            locOf(e.state, p) === d.target &&
            p.side !== e.state.pieces[d.units[0] ?? '']?.side,
        )
        .map((p) => `${p.defId}${isBroken(p) ? '(B)' : isPinned(p) ? '(P)' : ''}`);
      return `${a.type} [${[...d.units, ...d.sw].join(',')}] -> ${d.target} {${tgt.join(',')}}`;
    }
    case 'move.start':
      return `move.start [${((a.units as string[]) ?? []).join(',')}]`;
    case 'move.step':
    case 'advance':
    case 'rout.step':
      return `${a.type} -> ${String(a.to)}`;
    case 'cc.declare':
      return `cc.declare ${JSON.stringify(a.attacks)}`;
    default:
      return a.type;
  }
}

// ---------------------------------------------------------------- report

interface ErrorLine {
  scenarioId: string;
  seed: string;
  def: BotKey;
  att: BotKey;
  error: string;
}

const sumB = (r: Record<Bucket, number>): number => BUCKETS.reduce((s, b) => s + r[b], 0);

/** Continuous measures reported per game. */
const MEASURES: [string, (r: DiagRecord) => number][] = [
  ['def win', (r) => (r.defWin ? 1 : 0)],
  ['enemy elim', (r) => r.enemyElim],
  ['enemy breaks', (r) => r.enemyBreaks],
  ['enemy CVP lost', (r) => r.enemyCvpLost],
  ['own elim', (r) => r.ownElim],
  ['own breaks', (r) => r.ownBreaks],
  ['own CVP lost', (r) => r.ownCvpLost],
  ['final turn', (r) => r.finalTurn],
  ['fires total', (r) => sumB(r.fires)],
  ['fires PFPh', (r) => r.fires.PFPh],
  ['fires MPh (DFF)', (r) => r.fires.MPh],
  ['fires DFPh', (r) => r.fires.DFPh],
  ['fires AFPh', (r) => r.fires.AFPh],
  ['fire opps', (r) => sumB(r.fireOpps)],
  ['end w/ fire legal', (r) => sumB(r.endWithFire)],
  ['end w/ fire value>=.25', (r) => sumB(r.endWithGoodFire)],
  ['end w/ good fire DFF', (r) => r.endWithGoodFire.MPh],
  ['end w/ good fire DFPh', (r) => r.endWithGoodFire.DFPh],
  ['mean value of fires taken', (r) => (r.firedValueN > 0 ? r.firedValueSum / r.firedValueN : NaN)],
  ['move starts', (r) => r.moveStarts],
  ['move steps', (r) => r.moveSteps],
  ['non-end / turn', (r) => r.nonEnd / Math.max(1, r.finalTurn)],
  ['own VP (enemy CVP + own exit VP)', (r) => r.enemyCvpLost + r.ownExitVp],
  ['enemy VP (own CVP + enemy exit VP)', (r) => r.ownCvpLost + r.enemyExitVp],
  ['goal hexes held (def only)', (r) => r.goalHeld],
  ['goal hexes w/ attacker', (r) => r.goalAttIn],
  ['CC declared', (r) => r.ccDeclared],
  ['advances', (r) => r.advances],
  ['advances into enemy', (r) => r.advancesIntoEnemy],
  ['outcomeThrows', (r) => r.outcomeThrows],
  ['dispatchErrors', (r) => r.dispatchErrors],
];

const meanOf = (xs: number[]): number => {
  const v = xs.filter((x) => Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN;
};
const f2 = (x: number): string => (Number.isFinite(x) ? x.toFixed(2) : '–');

/** Deterministic PRNG for the bootstrap (mulberry32). */
function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Paired H2-H1 differences: mean, 95 % bootstrap CI (2000 resamples), sign test counts and two-sided p. */
function paired(d: number[]): {
  n: number;
  mean: number;
  lo: number;
  hi: number;
  pos: number;
  neg: number;
  p: number;
} {
  const v = d.filter((x) => Number.isFinite(x));
  const n = v.length;
  const mean = meanOf(v);
  const rnd = mulberry(12345);
  const boots: number[] = [];
  for (let b = 0; b < 2000 && n > 0; b++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += v[Math.floor(rnd() * n)]!;
    boots.push(s / n);
  }
  boots.sort((a, b) => a - b);
  const pos = v.filter((x) => x > 0).length;
  const neg = v.filter((x) => x < 0).length;
  // Two-sided exact sign test (normal approximation for m > 60).
  const m = pos + neg;
  let p = 1;
  if (m > 0) {
    const k = Math.min(pos, neg);
    if (m <= 60) {
      let c = 0;
      let binom = 1;
      for (let i = 0; i <= k; i++) {
        if (i > 0) binom = (binom * (m - i + 1)) / i;
        c += binom;
      }
      p = Math.min(1, (2 * c) / 2 ** m);
    } else {
      const z = (Math.abs(pos - neg) - 1) / Math.sqrt(m);
      p = Math.min(1, 2 * (1 - normCdf(z)));
    }
  }
  return {
    n,
    mean,
    lo: boots[Math.floor(0.025 * boots.length)] ?? NaN,
    hi: boots[Math.floor(0.975 * boots.length)] ?? NaN,
    pos,
    neg,
    p,
  };
}
function normCdf(z: number): number {
  // Abramowitz-Stegun 26.2.17
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const q =
    d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - q : q;
}

it.skipIf(!REPORT)('defender diagnostics report', () => {
  const lines = readFileSync(OUT, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as DiagRecord | ErrorLine);
  const errors = lines.filter((x): x is ErrorLine => 'error' in x);
  const all = lines.filter((x): x is DiagRecord => !('error' in x));
  const recs = all.filter((r) => !EXCLUDE.has(r.scenarioId));
  const out: string[] = [];
  out.push(`# Defender diagnostics (H1 vs H2 defender)`, '');
  out.push(
    `Games: ${all.length}, errors: ${errors.length}; aggregates exclude: ${[...EXCLUDE].join(', ') || 'none'} (${all.length - recs.length} games).`,
    '',
  );
  const key = (r: DiagRecord) => `${r.scenarioId}|${r.seed}|${r.att}`;
  for (const att of ['h1', 'h2', 'all'] as const) {
    const sub = recs.filter((r) => att === 'all' || r.att === att);
    const h1 = new Map(sub.filter((r) => r.def === 'h1').map((r) => [key(r), r]));
    const h2 = new Map(sub.filter((r) => r.def === 'h2').map((r) => [key(r), r]));
    const keys = [...h1.keys()].filter((k) => h2.has(k)).sort();
    out.push(
      `## Overall, attacker ${att === 'h1' ? 'R1 (heuristic)' : att === 'h2' ? 'heuristic2' : 'both'} (${keys.length} paired games)`,
      '',
    );
    out.push(
      '| measure | H1 def mean | H2 def mean | H2-H1 mean | 95% CI | H2>H1 / H2<H1 | sign p |',
      '|---|---|---|---|---|---|---|',
    );
    for (const [name, f] of MEASURES) {
      const a = keys.map((k) => f(h1.get(k)!));
      const b = keys.map((k) => f(h2.get(k)!));
      const pr = paired(keys.map((_, i) => b[i]! - a[i]!));
      out.push(
        `| ${name} | ${f2(meanOf(a))} | ${f2(meanOf(b))} | ${f2(pr.mean)} | [${f2(pr.lo)}, ${f2(pr.hi)}] | ${pr.pos} / ${pr.neg} | ${pr.p < 0.001 ? '<0.001' : pr.p.toFixed(3)} |`,
      );
    }
    out.push('');
  }
  // Per scenario (both attackers pooled; excluded scenarios listed and marked).
  const PER: [string, (r: DiagRecord) => number][] = [
    ['win', (r) => (r.defWin ? 1 : 0)],
    ['enemy elim', (r) => r.enemyElim],
    ['enemy breaks', (r) => r.enemyBreaks],
    ['own elim', (r) => r.ownElim],
    ['own breaks', (r) => r.ownBreaks],
    ['fires', (r) => sumB(r.fires)],
    ['DFF', (r) => r.fires.MPh],
    ['end w/ good fire', (r) => sumB(r.endWithGoodFire)],
    ['moves', (r) => r.moveStarts],
    ['goal held', (r) => r.goalHeld],
  ];
  for (const att of ['h1', 'h2'] as const) {
    out.push(
      `## Per scenario, attacker ${att === 'h1' ? 'R1' : 'H2'} (H1 def / H2 def means over seeds)`,
      '',
    );
    out.push(
      `| scenario | posture-relevant n | ${PER.map((x) => x[0]).join(' | ')} |`,
      `|---|---|${PER.map(() => '---').join('|')}|`,
    );
    const ids = [...new Set(all.map((r) => r.scenarioId))].sort();
    for (const id of ids) {
      const s1 = all.filter((r) => r.scenarioId === id && r.att === att && r.def === 'h1');
      const s2 = all.filter((r) => r.scenarioId === id && r.att === att && r.def === 'h2');
      if (s1.length + s2.length === 0) continue;
      const cells = PER.map(([, f]) => `${f2(meanOf(s1.map(f)))} / ${f2(meanOf(s2.map(f)))}`);
      out.push(
        `| ${id}${EXCLUDE.has(id) ? ' (excl.)' : ''} | ${s1.length}/${s2.length} | ${cells.join(' | ')} |`,
      );
    }
    out.push('');
  }
  // Gap ranking: scenarios by |H2-H1| of (enemy breaks + enemy elim) and of fires, pooled over attackers.
  out.push(
    '## Scenario gap ranking (pooled over attackers; H2-H1 means)',
    '',
    '| scenario | d(enemy breaks+elim) | d(own breaks+elim) | d(fires) | d(end w/ good fire) | d(win) |',
    '|---|---|---|---|---|---|',
  );
  const gaps = [...new Set(recs.map((r) => r.scenarioId))].map((id) => {
    const m = (def: BotKey, f: (r: DiagRecord) => number) =>
      meanOf(recs.filter((r) => r.scenarioId === id && r.def === def).map(f));
    const g = (f: (r: DiagRecord) => number) => m('h2', f) - m('h1', f);
    return {
      id,
      cas: g((r) => r.enemyBreaks + r.enemyElim),
      own: g((r) => r.ownBreaks + r.ownElim),
      fires: g((r) => sumB(r.fires)),
      end: g((r) => sumB(r.endWithGoodFire)),
      win: g((r) => (r.defWin ? 1 : 0)),
    };
  });
  gaps.sort((a, b) => a.cas - b.cas || a.fires - b.fires);
  for (const x of gaps)
    out.push(
      `| ${x.id} | ${f2(x.cas)} | ${f2(x.own)} | ${f2(x.fires)} | ${f2(x.end)} | ${f2(x.win)} |`,
    );
  out.push('');
  // Fire opportunities per bucket.
  out.push(
    '## Fire decisions per phase bucket (sums over all non-excluded games)',
    '',
    '| def | bucket | opps | fires | end w/ fire legal | end w/ value>=.25 |',
    '|---|---|---|---|---|---|',
  );
  for (const def of ['h1', 'h2'] as BotKey[]) {
    const sub = recs.filter((r) => r.def === def);
    for (const b of BUCKETS) {
      const s = (f: (r: DiagRecord) => number) => sub.reduce((acc, r) => acc + f(r), 0);
      out.push(
        `| ${def} | ${b} | ${s((r) => r.fireOpps[b])} | ${s((r) => r.fires[b])} | ${s((r) => r.endWithFire[b])} | ${s((r) => r.endWithGoodFire[b])} |`,
      );
    }
  }
  const tot = (def: BotKey, f: (r: DiagRecord) => number) =>
    recs.filter((r) => r.def === def).reduce((a, r) => a + f(r), 0);
  out.push(
    '',
    `Mean best legal value at an end-with-fire decision: H1 ${f2(tot('h1', (r) => r.endBestValueSum) / tot('h1', (r) => sumB(r.endWithFire)))}, H2 ${f2(tot('h2', (r) => r.endBestValueSum) / tot('h2', (r) => sumB(r.endWithFire)))}; mean best R1 severity there: H1 ${f2(tot('h1', (r) => r.endBestSevSum) / tot('h1', (r) => sumB(r.endWithFire)))}, H2 ${f2(tot('h2', (r) => r.endBestSevSum) / tot('h2', (r) => sumB(r.endWithFire)))}.`,
  );
  out.push(
    `H2 counters over all games: outcomeThrows ${tot('h2', (r) => r.outcomeThrows)} (H1-def games: ${tot('h1', (r) => r.outcomeThrows)}), dispatchErrors ${tot('h2', (r) => r.dispatchErrors)} (H1-def games: ${tot('h1', (r) => r.dispatchErrors)}).`,
  );
  if (errors.length > 0)
    out.push(
      '',
      '## Games that threw',
      '',
      ...errors.map(
        (e) => `- ${e.scenarioId} ${e.def} vs ${e.att} ${e.seed}: ${e.error.split('\n')[0]}`,
      ),
    );
  mkdirSync(dirname(REPORT_OUT), { recursive: true });
  writeFileSync(REPORT_OUT, out.join('\n') + '\n');
  console.log(out.join('\n'));
});
