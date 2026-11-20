/**
 * Feasibility of beating `pass` as the attacker, per starter-kit scenario: which (scenario, attacker) pairs the
 * acceptance gates must leave out (`H2_EXCLUDED`). Run from `packages/bots`, always in the background:
 *   SEEDS=10 SCEN=all ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/feasibility.eval.ts
 *
 * For every scenario, with the attacker played by Heuristic 2 and the defender by `pass`, over seeds `d0..d<SEEDS-1>`:
 *   (1) the default Heuristic 2;
 *   (2) the all-in variant (no exposure, stop-on-threat or loss-ratio caution; always in the all-in turn window);
 *   (3) a static bound on the attacker's view at its first Movement Phase (its own pieces only, zero threat; the best over
 *       the seeds, as entry hexes are drawn per game): for exit goals the VP (or
 *       half-squad equivalents) of the own units whose cheapest `findPath` to an exit hex takes at most the own
 *       Movement Phases left, for control/presence goals the targets reachable in time, against the requirement.
 * Class: `feasible` when (1) or (2) won any game; `infeasible` when the bound is below the requirement; else `doubtful`.
 * The bound is optimistic (units move alone, no threat, the exit step is free), so a bound below the requirement is
 * safe evidence of infeasibility while a bound at or above it says nothing against the bot.
 *
 * Env (defaults in brackets):
 *   SCEN    `all` (the starter-kit PLAYABLE_SCENARIOS) or a comma list of ids       [all]
 *   SEEDS   games per (scenario, variant)                                           [10]
 *   LOS     `grid` | `pixel`                                                        [grid]
 *   SHARD   `k/n`: this process handles the scenarios whose index i has i % n == k  [0/1]
 *   OUT     JSONL path (one line per scenario, appended; truncated when SHARD n = 1) [eval/out/feasibility.jsonl]
 *   REPORT  path of a JSONL: no games are played; the markdown table of its rows is printed and written to
 *           `<path without .jsonl>.md`
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { it } from 'vitest';
import { PLAYABLE_SCENARIOS, scenarioById, scenariosOfRuleset } from '@asl/content';
import { redactState, statics } from '@asl/rules';
import type { ScenarioDef, VictoryCondition } from '@asl/rules';
import type { HexId, PieceId, QueryEnv, SideId } from '@asl/engine';
import { makeHeuristic2Bot, passBot } from '../src';
import type { BotRuntime } from '../src';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import { findPath } from '../src/heuristic2/path';
import { ownStacks } from '../src/heuristic2/roles';
import { buildThreatMap } from '../src/heuristic2/threat';
import { turnBudget } from '../src/heuristic2/turns';
import { buildGoalTree } from '../src/heuristic2/vc';
import type { Goal } from '../src/heuristic2/vc';
import { advanceUntil, attackerOf, playMatch } from '../test/harness';

const env = (name: string, def: string): string => process.env[name] || def;
const SCEN = env('SCEN', 'all');
const SEEDS = Number(env('SEEDS', '10'));
const LOS = env('LOS', 'grid') as 'grid' | 'pixel';
const [SHARD_K, SHARD_N] = env('SHARD', '0/1').split('/').map(Number) as [number, number];
const OUT = env('OUT', 'eval/out/feasibility.jsonl');
const REPORT = process.env.REPORT;

/** The all-in variant of the bot: every caution of the maneuver switched off. */
export const ALL_IN = { wPathExposure: 0, pStopThreat: 1e9, pAllInTurns: 99, pManeuverSurplus: 99, wVetoRisk: 0, wLossRatio: 0 } as const;

export type FeasibilityClass = 'feasible' | 'infeasible' | 'doubtful';

interface VariantResult {
  games: number;
  wins: number;
  /** Games without a result at the step cap. */
  capped: number;
  /** Games by `result.reason` ("" when capped). */
  reasons: Record<string, number>;
  /** Mean game turn at the end of the games. */
  meanFinalTurn: number;
  /** Seeds that threw. */
  errors: number;
}

export interface FeasibilityRow {
  scenario: string;
  side: SideId;
  turns: number;
  ownMphLeft: number;
  default: VariantResult;
  allIn: VariantResult;
  /** One text per leaf of the goal tree: `exit VP 8/20`. */
  bound: string;
  /** The bound meets the requirement (`true`), is below it (`false`) or does not exist for the goal (`null`). */
  boundOk: boolean | null;
  class: FeasibilityClass;
}

/** What one own unit can reach: the number of turns of its cheapest path to any of `goals` (Infinity when none). */
type Reach = (unit: PieceId, from: HexId, goals: readonly HexId[]) => number;

function reachOf(e: QueryEnv, side: SideId): Reach {
  const p = DEFAULT_PARAMS2;
  const threat = buildThreatMap(e, side, p, []);
  const cache = new Map<string, number>();
  return (unit, from, goals) => {
    const def = e.state.pieces[unit]!.defId;
    const key = `${from}|${def}|${goals.join(',')}`;
    let t = cache.get(key);
    if (t === undefined) {
      const r = findPath(e, side, { units: [unit], from, goals: [...goals], threat, enemies: [] }, p);
      t = r.reachable ? r.turnsNeeded : Infinity;
      cache.set(key, t);
    }
    return t;
  };
}

interface Bound {
  text: string;
  ok: boolean | null;
  /** How close the bound is to the requirement, in [0, 1] (the weakest leaf of an AND, the best of an OR); -1 without a bound. */
  score: number;
}

const ratio = (got: number, req: number): number => (req <= 0 ? 1 : Math.min(1, got / req));

const kindOf = (e: QueryEnv, u: PieceId): string => statics(e).counters[e.state.pieces[u]!.defId]?.kind ?? '';

/** The condition at index path `id` (`0`, `0.1`, ...) of the scenario's victory list. */
function conditionAt(sc: ScenarioDef, id: string): VictoryCondition | undefined {
  const [first, ...rest] = id.split('.').map(Number);
  let vc: VictoryCondition | undefined = sc.victory[first!];
  for (const i of rest) vc = vc && (vc.kind === 'all' || vc.kind === 'any') ? vc.of[i] : undefined;
  return vc;
}

/** The static bound of a goal on the view `e` of `side`, with `left` own Movement Phases ahead. */
function boundOf(e: QueryEnv, sc: ScenarioDef, side: SideId, g: Goal, left: number, reach: Reach): Bound {
  if (g.verb === 'veto') return { text: '', ok: true, score: 1 };
  if (g.verb === 'all' || g.verb === 'any') {
    const kids = g.children.filter((c) => c.verb !== 'veto').map((c) => boundOf(e, sc, side, c, left, reach));
    const text = kids.map((k) => k.text).filter(Boolean).join(g.verb === 'all' ? ' AND ' : ' OR ');
    const shown = kids.length > 1 ? `(${text})` : text;
    const scores = kids.map((k) => k.score);
    if (g.verb === 'all') return { text: shown, ok: kids.some((k) => k.ok === false) ? false : kids.every((k) => k.ok === true) ? true : null, score: scores.length > 0 ? Math.min(...scores) : -1 };
    return { text: shown, ok: kids.some((k) => k.ok === true) ? true : kids.every((k) => k.ok === false) ? false : null, score: scores.length > 0 ? Math.max(...scores) : -1 };
  }
  const vc = conditionAt(sc, g.id);
  const units = ownStacks(e, side).flatMap((s) => s.units.map((u) => ({ u, hex: s.hex })));
  const within = (u: { u: PieceId; hex: HexId }, goals: readonly HexId[]): boolean => goals.length > 0 && reach(u.u, u.hex, goals) <= left;
  const counters = statics(e).counters;
  if (g.verb === 'exit' && vc?.kind === 'exitVp') {
    const hexes = g.exit?.hexes ?? [];
    let vp = 0;
    let armour = 0;
    for (const u of units) {
      if (!within(u, hexes)) continue;
      const v = e.query('vp.exit', { unit: u.u }, 0);
      vp += v;
      if (kindOf(e, u.u) === 'vehicle') armour += v;
    }
    const armourReq = g.exit?.afvVpRequired ?? 0;
    const req = vc.vp;
    return { text: `exit VP ${vp}/${req}${armourReq > 0 ? `, armour ${armour}/${armourReq}` : ''}`, ok: vp >= req && armour >= armourReq, score: Math.min(ratio(vp, req), ratio(armour, armourReq)) };
  }
  if (g.verb === 'exit' && vc?.kind === 'exitForce') {
    const hexes = g.exit?.hexes ?? [];
    let hs = 0;
    let leaders = 0;
    for (const u of units) {
      if (!within(u, hexes)) continue;
      const k = kindOf(e, u.u);
      if (k === 'squad') hs += 2;
      else if (k === 'hs' || k === 'crew') hs += 1;
      else if (k === 'leader') leaders++;
    }
    return { text: `exit HS ${hs}/${vc.hsEquivalents}, leaders ${leaders}/${vc.smc}`, ok: hs >= vc.hsEquivalents && leaders >= vc.smc, score: Math.min(ratio(hs, vc.hsEquivalents), ratio(leaders, vc.smc)) };
  }
  if (g.verb === 'control' && g.required !== null) {
    // Targets (a hex, a building, a gun hex) a unit can reach in time; one unit holds one target.
    const targets = g.targets.map((t) => t.hexes);
    const reachable = targets.filter((hs) => units.some((u) => within(u, hs))).length;
    const bodies = units.filter((u) => targets.some((hs) => within(u, hs))).length;
    const b = Math.min(reachable, bodies);
    return { text: `control ${b}/${g.required}`, ok: b >= g.required, score: ratio(b, g.required) };
  }
  if (g.verb === 'presence' && vc && (vc.kind === 'goodOrderVp' || vc.kind === 'squadEquivalentsIn') && g.required !== null) {
    const area = [...new Set(g.targets.flatMap((t) => t.hexes))];
    let total = 0;
    for (const u of units) {
      if (!within(u, area)) continue;
      const k = kindOf(e, u.u);
      if (vc.kind === 'goodOrderVp') total += k === 'squad' || k === 'crew' ? 2 : k === 'hs' ? 1 : k === 'leader' ? 1 + Math.max(0, -((counters[e.state.pieces[u.u]!.defId] as { leadership?: number }).leadership ?? 0)) : 0;
      else total += k === 'squad' ? 1 : k === 'hs' || k === 'crew' ? 0.5 : k === 'vehicle' ? (vc.afvSe ?? 0) : 0;
    }
    return { text: `presence ${total}/${g.required}`, ok: total >= g.required, score: ratio(total, g.required) };
  }
  if (g.verb === 'vpTally' && vc?.kind === 'vpTally' && !vc.sources.some((x) => x.kind === 'casualtyVp')) {
    // Hexes a unit can reach in time (one body per hex) and, from the card's order of battle, the units to eliminate.
    let total = 0;
    for (const src of vc.sources) {
      if (src.kind === 'controlledHexes') {
        const hexes = src.hexes.filter((h) => !!statics(e).map.hex(h));
        const reachable = hexes.filter((h) => units.some((u) => within(u, [h]))).length;
        const bodies = units.filter((u) => hexes.some((h) => within(u, [h]))).length;
        total += src.vp * Math.min(reachable, bodies);
      } else if (src.kind === 'eliminated') {
        const n = sc.forces.filter((f) => f.side !== side).reduce((a, f) => a + f.units.reduce((b, x) => b + (src.defs.includes(x.def) ? x.count : 0) + (x.withSw?.filter((d) => src.defs.includes(d)).length ?? 0) * x.count, 0), 0);
        total += src.vp * n;
      }
    }
    return { text: `vpTally ${total}/${vc.vp}`, ok: total >= vc.vp, score: ratio(total, vc.vp) };
  }
  if (g.verb === 'together' && vc?.kind === 'forcesInBuilding') {
    // A building each group can reach with a unit of one of its forces. A group none of whose units is on the map yet
    // (a later entry) leaves the bound open.
    const forceOf = (u: PieceId): string | undefined => sc.forces[e.state.pieces[u]!.tags['force'] as number]?.id;
    const present = vc.groups.map((gr) => units.filter((u) => gr.forces.includes(forceOf(u.u) ?? '')));
    if (present.some((m) => m.length === 0)) return { text: 'together: a group is not on the map yet (no static bound)', ok: null, score: -1 };
    const buildings = new Map<string, HexId[]>();
    for (const h of statics(e).map.hexes()) if (h.buildingId) buildings.set(h.buildingId, [...(buildings.get(h.buildingId) ?? []), h.id]);
    const good = [...buildings.values()].filter((hs) => present.every((m) => m.some((u) => within(u, hs)))).length;
    return { text: `together: ${good} of ${buildings.size} buildings reachable by every group`, ok: good > 0, score: good > 0 ? 1 : 0 };
  }
  return { text: `${g.verb}: no static bound`, ok: null, score: -1 };
}

/** The static bound of `side` on its first-turn view of the game with `seed`. */
async function staticBound(sc: ScenarioDef, side: SideId, seed: string): Promise<{ bound: Bound; ownMphLeft: number }> {
  // The first Movement Phase: entering stacks get their entry hexes at its start (the Rally Phase view has none yet).
  const { engine, state } = await advanceUntil({ scenario: sc, seed, until: (s) => s.attacker === side && s.phase === 'MPh' });
  // The view of the side (own pieces; the enemy only as far as it may see it): the real state is not read further.
  const e = engine.env(redactState(engine, state, side));
  const tree = buildGoalTree(e, side);
  const left = turnBudget(e, side, DEFAULT_PARAMS2).ownMphLeft;
  const reach = reachOf(e, side);
  // The top-level conditions are an OR.
  const kids = tree.roots.map((r) => boundOf(e, sc, side, r, left, reach));
  const text = kids.map((k) => k.text).filter(Boolean).join(' OR ');
  const ok = kids.some((k) => k.ok === true) ? true : kids.length > 0 && kids.every((k) => k.ok === false) ? false : null;
  return { bound: { text, ok, score: kids.length > 0 ? Math.max(...kids.map((k) => k.score)) : -1 }, ownMphLeft: left };
}

/**
 * The best bound over the seeds' first views: entry hexes are drawn per game, so the bound that matters for
 * feasibility is the most favourable one (the bound is an upper bound, never a prediction).
 */
async function bestBound(sc: ScenarioDef, side: SideId, seeds: number): Promise<{ bound: Bound; ownMphLeft: number }> {
  let best: { bound: Bound; ownMphLeft: number } | undefined;
  for (let i = 0; i < Math.max(1, seeds); i++) {
    const b = await staticBound(sc, side, `d${i}`);
    if (!best || (b.bound.ok === true && best.bound.ok !== true) || (best.bound.ok !== true && b.bound.score > best.bound.score)) best = b;
  }
  return best!;
}

async function runVariant(sc: ScenarioDef, side: SideId, bot: BotRuntime): Promise<VariantResult> {
  const res: VariantResult = { games: 0, wins: 0, capped: 0, reasons: {}, meanFinalTurn: 0, errors: 0 };
  let turns = 0;
  for (let i = 0; i < SEEDS; i++) {
    const players: Record<SideId, BotRuntime> = {};
    for (const s of sc.sides) players[s.side] = s.side === side ? bot : passBot;
    try {
      const r = await playMatch({ scenario: sc, seed: `d${i}`, bots: players, los: LOS });
      res.games++;
      if (r.winner === side) res.wins++;
      if (r.capped) res.capped++;
      const reason = r.reason ?? '';
      res.reasons[reason] = (res.reasons[reason] ?? 0) + 1;
      turns += r.finalTurn;
    } catch {
      res.errors++;
    }
  }
  res.meanFinalTurn = res.games > 0 ? Math.round((turns / res.games) * 10) / 10 : 0;
  return res;
}

export function classify(wins: number, boundOk: boolean | null): FeasibilityClass {
  if (wins > 0) return 'feasible';
  return boundOk === false ? 'infeasible' : 'doubtful';
}

/** The markdown table of the rows. */
export function renderTable(rows: readonly FeasibilityRow[]): string {
  const head = ['scenario', 'side', 'turns', `wins default`, 'wins all-in', 'bound vs required', 'class'];
  const lines = [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`];
  for (const r of rows) {
    const cell = (v: VariantResult) => `${v.wins}/${v.games}${v.capped > 0 ? ` (${v.capped} capped)` : ''}${v.errors > 0 ? ` (${v.errors} err)` : ''}`;
    lines.push(`| ${[r.scenario, r.side, `${r.turns}`, cell(r.default), cell(r.allIn), r.bound || 'n/a', r.class].join(' | ')} |`);
  }
  return lines.join('\n');
}

const sortRows = (rows: FeasibilityRow[]): FeasibilityRow[] => rows.sort((a, b) => (a.scenario < b.scenario ? -1 : a.scenario > b.scenario ? 1 : 0));

it.skipIf(!!REPORT)('feasibility', async () => {
  if (!Number.isInteger(SHARD_K) || !Number.isInteger(SHARD_N) || SHARD_N < 1 || SHARD_K < 0 || SHARD_K >= SHARD_N) throw new Error('SHARD must be k/n with 0 <= k < n');
  const scenarios =
    SCEN === 'all'
      ? scenariosOfRuleset('starter-kit', PLAYABLE_SCENARIOS)
      : SCEN.split(',').map((id) => {
          const sc = scenarioById(id.trim());
          if (!sc) throw new Error(`unknown scenario "${id}"`);
          return sc;
        });
  mkdirSync(dirname(OUT), { recursive: true });
  if (SHARD_N === 1) writeFileSync(OUT, '');
  const bots = { default: makeHeuristic2Bot(), allIn: makeHeuristic2Bot({ ...ALL_IN }) };
  for (const [i, sc] of scenarios.entries()) {
    if (i % SHARD_N !== SHARD_K) continue;
    const side = attackerOf(sc);
    const { bound, ownMphLeft } = await bestBound(sc, side, SEEDS);
    const def = await runVariant(sc, side, bots.default);
    const allIn = await runVariant(sc, side, bots.allIn);
    const row: FeasibilityRow = {
      scenario: sc.id,
      side,
      turns: sc.turns,
      ownMphLeft,
      default: def,
      allIn,
      bound: bound.text,
      boundOk: bound.ok,
      class: classify(def.wins + allIn.wins, bound.ok),
    };
    appendFileSync(OUT, JSON.stringify(row) + '\n');
  }
}, 86_400_000);

it.skipIf(!REPORT)('report', () => {
  const rows = sortRows(
    readFileSync(REPORT!, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as FeasibilityRow),
  );
  const table = renderTable(rows);
  writeFileSync(REPORT!.replace(/\.jsonl$/, '') + '.md', table + '\n');
  console.log(table);
});
