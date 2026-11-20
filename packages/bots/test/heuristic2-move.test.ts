import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { exitVp, redactState, statics, vehicleExitVp } from '@asl/rules';
import type { Action, Engine, GameState, HexId, PieceId, SideId } from '@asl/engine';
import type { ScenarioDef, VictoryCondition } from '@asl/rules';
import { heuristic2Bot, makeHeuristic2Bot, passBot, randomBot } from '../src';
import type { BotRuntime } from '../src';
import { newMemory } from '../src/heuristic2/context';
import type { H2Context, H2Memory } from '../src/heuristic2/context';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import { buildTurnPlan, currentPlan } from '../src/heuristic2/plan';
import type { TurnPlan } from '../src/heuristic2/plan';
import { advanceUntil, attackerOf, playMatch } from './harness';
import type { MatchRecord } from './harness';

/** `bot` on `side`, `opp` on every other side. */
function seat(sc: { sides: { side: SideId }[] }, side: SideId, bot: BotRuntime, opp: BotRuntime): Record<SideId, BotRuntime> {
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === side ? bot : opp;
  return bots;
}

/** H2 as the attacker of `id` against `opp` with seed `seed`. */
async function attack(id: string, seed: string, opp: BotRuntime = passBot, onDecision?: Parameters<typeof playMatch>[0]['onDecision']): Promise<MatchRecord> {
  const sc = scenarioById(id)!;
  return playMatch({ scenario: sc, seed, bots: seat(sc, attackerOf(sc), heuristic2Bot, opp), onDecision });
}

/** Infantry (squads, half-squads, crews, leaders) of `side` in `state`, eliminated ones included. */
function infantryOf(engine: Engine, state: GameState, side: SideId): PieceId[] {
  const counters = statics(engine.env(state)).counters;
  return Object.values(state.pieces)
    .filter((p) => p.side === side && ['squad', 'hs', 'crew', 'leader'].includes(counters[p.defId]?.kind ?? ''))
    .map((p) => p.id)
    .sort();
}

describe('heuristic2 movement vs pass', () => {
  const SEEDS = ['d0', 'd1', 'd2'];
  /** The three demo-crossroads games, played once (lazily) and shared, so each test is independent of the others under `-t`. */
  let crossroadsGames: Promise<MatchRecord[]> | undefined;
  const crossroads = (): Promise<MatchRecord[]> =>
    (crossroadsGames ??= (async () => {
      const out: MatchRecord[] = [];
      for (const seed of SEEDS) out.push(await attack('demo-crossroads', seed));
      return out;
    })());

  it.each(SEEDS)('demo-crossroads %s wins', async (seed) => {
    const m = (await crossroads())[SEEDS.indexOf(seed)]!;
    expect(m.capped).toBe(false);
    expect(m.winner).toBe(m.attacker);
    expect(m.sides[m.attacker]!.actions).toBeLessThanOrEqual(1500);
  }, 120_000);

  it('demo-crossroads: fewer than 15% zero-step moves across the three games', async () => {
    const games = await crossroads();
    expect(games).toHaveLength(3);
    const starts = games.reduce((s, m) => s + m.sides[m.attacker]!.moveStarts, 0);
    const zero = games.reduce((s, m) => s + m.sides[m.attacker]!.zeroStepMoves, 0);
    expect(starts).toBeGreaterThan(0);
    expect(zero / starts).toBeLessThan(0.15);
  }, 120_000);

  it.each(['sk-s7', 'sk-s8'])('%s d0 wins', async (id) => {
    const m = await attack(id, 'd0');
    expect(m.capped).toBe(false);
    expect(m.winner).toBe(m.attacker);
  }, 120_000);

  it('sk-s29 d0: the entering force enters, is not annihilated, and wins', async () => {
    const sc = scenarioById('sk-s29')!;
    const am = attackerOf(sc);
    const { engine } = newGame(sc, 'd0', { los: 'grid' });
    let checked = false;
    const m = await attack('sk-s29', 'd0', passBot, (ev) => {
      if (checked || ev.side !== am || ev.real.turn < 2) return;
      checked = true;
      // At the first am decision of Turn 2 every am infantry unit still in play is on the map.
      for (const id of infantryOf(engine, ev.real, am)) {
        const loc = ev.real.pieces[id]!.loc;
        expect(loc.kind === 'hex' || loc.kind === 'eliminated' ? loc.kind : `${id}:${loc.kind}`).toBe('hex');
      }
    });
    expect(checked).toBe(true);
    expect(m.reason === 'annihilation' && m.winner !== am).toBe(false);
    expect(m.winner).toBe(am);
  }, 120_000);

  it('sk-s30 d0: the infantry exits at least 4 VP', async () => {
    const sc = scenarioById('sk-s30')!;
    const am = attackerOf(sc);
    let last: GameState | undefined;
    const m = await attack('sk-s30', 'd0', passBot, (ev) => (last = ev.real));
    expect(m.capped).toBe(false);
    // The final state: replay the last action on the last state seen.
    const { engine } = newGame(sc, 'd0', { los: 'grid' });
    const final = engine.submit(last!, m.actions[m.actions.length - 1]!).state;
    const env = engine.env(final);
    expect(exitVp(env, am) - vehicleExitVp(env, am)).toBeGreaterThanOrEqual(4);
  }, 120_000);

  it('is deterministic: demo-crossroads vs random d0 twice gives the same actions', async () => {
    const a = await attack('demo-crossroads', 'd0', randomBot);
    const b = await attack('demo-crossroads', 'd0', randomBot);
    expect(a.actions).toEqual(b.actions);
  }, 120_000);
});

describe('plan refresh after a move', () => {
  it('refreshPaths runs once a stack has moved (planSig changes) and only then', async () => {
    const sc = scenarioById('demo-crossroads')!;
    const am = attackerOf(sc);
    const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.phase === 'MPh' && s.attacker === am && amOnMapTurn1(s) });
    const mem: H2Memory = newMemory();
    const init = { scenario: sc, side: am, engine, seed: 'd0' };
    const plans: unknown[] = [];
    const ctxOf = (s: GameState): H2Context => {
      const view = redactState(engine, s, am);
      return { env: engine.env(view), view, side: am, legal: engine.legalActions(s, am), rand: () => 0, p: DEFAULT_PARAMS2, mem, init, hooks: { onPlan: (pl) => plans.push(pl) } };
    };
    const p1 = currentPlan(ctxOf(state));
    const sig1 = mem.planSig;
    expect(plans).toHaveLength(1);
    // No change: the same plan, no refresh.
    expect(currentPlan(ctxOf(state))).toBe(p1);
    expect(plans).toHaveLength(1);

    // Move the first MANEUVER stack one hex along its path and end the move.
    const mover = p1.assignments.find((a) => a.role === 'maneuver' && !a.stack.offboard && (a.path?.hexes.length ?? 0) >= 2)!;
    expect(mover).toBeDefined();
    let s = state;
    const take = (pick: (a: Action) => boolean, what: string) => {
      const a = engine.legalActions(s, am).find(pick);
      expect(a, `${what} legal`).toBeDefined();
      s = engine.submit(s, a!).state;
    };
    take((a) => a.type === 'move.start' && [...(a.units as PieceId[])].sort().join(',') === mover.stack.key, 'move.start');
    take((a) => a.type === 'move.step' && a.to === mover.path!.hexes[1], 'move.step');
    take((a) => a.type === 'move.end', 'move.end');

    const p2 = currentPlan(ctxOf(s));
    expect(plans).toHaveLength(2);
    expect(p2).not.toBe(p1);
    expect(p2.key).toBe(p1.key);
    expect(mem.planSig).not.toBe(sig1);
    // The moved stack keeps its assignment; every unmoved MANEUVER stack's path starts at its own hex.
    expect(p2.byUnit.get(mover.stack.units[0]!)?.role).toBe('maneuver');
    for (const a of p2.assignments) {
      if (a.role === 'maneuver' && a.stack.key !== mover.stack.key) expect(a.path!.hexes[0]).toBe(a.stack.hex);
    }
    // And again no refresh without another move.
    expect(currentPlan(ctxOf(s))).toBe(p2);
    expect(plans).toHaveLength(2);
  }, 120_000);
});

/** The am MPh decision of Turn 1 with at least one am unit on the map. */
function amOnMapTurn1(s: GameState): boolean {
  return s.turn === 1 && Object.values(s.pieces).some((p) => p.side === 'am' && p.loc.kind === 'hex');
}

// ---------------------------------------------------------------------------------------------------------------------
// buildTurnPlan: holders of Controlled hexes (plan.ts)

/** The sk-s7 target hexes (stone buildings), the first ones by the card's order. */
const S7_HEXES = (scenarioById('sk-s7')!.victory[0] as { of: { of: { hexes: HexId[] }[] }[] }).of[1]!.of[0]!.hexes;

/**
 * The am plan on sk-s7 (am MPh, Turn 1) with `victory` in place of the card's, the am stacks moved: stack i to
 * `place[i]` (null: where it stands), and `controlled` hexes Controlled by am. Returns the plan and each moved stack's
 * key by its new hex.
 */
async function positionPlan(victory: VictoryCondition[], place: (HexId | null)[], controlled: HexId[]): Promise<{ plan: TurnPlan; keyAt: Map<HexId, string> }> {
  const sc: ScenarioDef = { ...scenarioById('sk-s7')!, victory };
  const am = 'am';
  const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.phase === 'MPh' && s.attacker === am && amOnMapTurn1(s) });
  const pieces = { ...state.pieces };
  const byHex = new Map<HexId, PieceId[]>();
  for (const id of Object.keys(pieces).sort()) {
    const pc = pieces[id]!;
    if (pc.side === am && pc.loc.kind === 'hex') byHex.set(pc.loc.hex, [...(byHex.get(pc.loc.hex) ?? []), id]);
  }
  const stacks = [...byHex.values()];
  expect(stacks.length).toBeGreaterThanOrEqual(place.length);
  const keyAt = new Map<HexId, string>();
  place.forEach((to, i) => {
    if (to === null) return;
    for (const id of stacks[i]!) pieces[id] = { ...pieces[id]!, loc: { kind: 'hex', hex: to } };
    keyAt.set(to, [...stacks[i]!].sort().join(','));
  });
  const ctl = (state.ext['sk1.control'] as { hexes: Record<HexId, SideId>; buildings: Record<string, SideId> } | undefined) ?? { hexes: {}, buildings: {} };
  const hexes = { ...ctl.hexes };
  for (const h of controlled) hexes[h] = am;
  const s: GameState = { ...state, pieces, ext: { ...state.ext, 'sk1.control': { ...ctl, hexes } } };
  const view = redactState(engine, s, am);
  const ctx: H2Context = {
    env: engine.env(view),
    view,
    side: am,
    legal: engine.legalActions(s, am),
    rand: () => 0,
    p: DEFAULT_PARAMS2,
    mem: newMemory(),
    init: { scenario: sc, side: am, engine, seed: 'd0' },
    hooks: {},
  };
  return { plan: buildTurnPlan(ctx), keyAt };
}

/** Target hexes with no ge piece in them (the am stacks are put there). */
async function freeTargets(n: number): Promise<HexId[]> {
  const sc = scenarioById('sk-s7')!;
  const { state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.phase === 'MPh' && s.attacker === 'am' && amOnMapTurn1(s) });
  const ge = new Set(Object.values(state.pieces).flatMap((p) => (p.side !== 'am' && p.loc.kind === 'hex' ? [p.loc.hex] : [])));
  const out = S7_HEXES.filter((h) => !ge.has(h)).slice(0, n);
  expect(out).toHaveLength(n);
  return out;
}

const roleAt = (plan: TurnPlan, key: string) => plan.assignments.find((a) => a.stack.key === key)?.role;

describe('buildTurnPlan: holders of Controlled hexes', () => {
  const control = (atLeast: number): VictoryCondition[] => [{ kind: 'controlHexes', side: 'am', hexes: S7_HEXES, atLeast }];

  it('releases the holders to MANEUVER when the free stacks cannot meet the demand', async () => {
    const t = await freeTargets(5);
    // Every moved stack on a Controlled hex, the 6th (if any) too: free = 0 < demand = 15 - 5.
    const { plan, keyAt } = await positionPlan(control(15), t, t);
    expect(plan.posture).toBeNull();
    const roles = [...keyAt.values()].map((k) => roleAt(plan, k));
    expect(roles).not.toContain('hold');
    expect(roles).toContain('maneuver');
  }, 120_000);

  it('keeps them HOLD when the free stacks meet the demand', async () => {
    const t = await freeTargets(14);
    // Four stacks on Controlled hexes, the others where they stand; 14 Controlled: demand = 15 - 14 = 1 <= free.
    const { plan, keyAt } = await positionPlan(control(15), t.slice(0, 4), t);
    const free = plan.assignments.filter((a) => !t.includes(a.stack.hex) && !a.stack.offboard);
    expect(free.length).toBeGreaterThanOrEqual(1);
    for (const k of keyAt.values()) expect(roleAt(plan, k)).toBe('hold');
  }, 120_000);

  it('never releases a presence or vpTally holder', async () => {
    const t = await freeTargets(5);
    const conditions: VictoryCondition[][] = [
      [{ kind: 'squadEquivalentsIn', side: 'am', hexes: S7_HEXES, atLeast: 30 }],
      [{ kind: 'vpTally', side: 'am', vp: 100, sources: [{ kind: 'controlledHexes', hexes: S7_HEXES, vp: 1, label: 'hexes' }] }],
    ];
    for (const victory of conditions) {
      const { plan, keyAt } = await positionPlan(victory, t, t);
      for (const k of keyAt.values()) expect(roleAt(plan, k), `${victory[0]!.kind}`).toBe('hold');
    }
  }, 120_000);
});
