/**
 * [FIX-002] `fixLosFp`: the plan for a `losFp` leaf (a firepower requirement against Locations in line of sight, no Area Fire)
 * (a) demands as many MANEUVER stacks as the missing firepower needs, (b) accepts only goal hexes from which the stack's own
 * normal range (not Long Range) reaches a counted target hex with a clear LOS. With the flag 0 everything is as before.
 * Position: sk-s31 at the start of Turn 1's Movement Phase, the Italian attacker (its stacks are still off the map, entering on
 * the north and west edges); its second victory condition is the 12 FP the railroad must see (the first one, a building, is the other branch).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { scenarioById } from '@asl/content';
import { redactState, statics } from '@asl/rules';
import type { Engine, GameState, HexId, QueryEnv, SideId } from '@asl/engine';
import { newMemory } from '../src/heuristic2/context';
import type { H2Context } from '../src/heuristic2/context';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import type { Heuristic2Params } from '../src/heuristic2/params';
import { defendAssignments } from '../src/heuristic2/defend';
import { buildTurnPlan, goalHexesFor, losFpDemand, stackRange } from '../src/heuristic2/plan';
import type { TurnPlan } from '../src/heuristic2/plan';
import { ownStacks } from '../src/heuristic2/roles';
import type { StackInfo } from '../src/heuristic2/roles';
import { buildThreatMap, enemyStacks } from '../src/heuristic2/threat';
import { turnBudget } from '../src/heuristic2/turns';
import { buildGoalTree } from '../src/heuristic2/vc';
import type { Goal } from '../src/heuristic2/vc';
import { advanceUntil } from './harness';

const SIDE: SideId = 'it';

interface Pos {
  engine: Engine;
  state: GameState;
  view: GameState;
  env: QueryEnv;
}
let pos: Pos;

beforeAll(async () => {
  const { engine, state } = await advanceUntil({ scenario: scenarioById('sk-s31')!, seed: 'd0', until: (s) => s.phase === 'MPh' && s.turn === 1 });
  const view = redactState(engine, state, SIDE);
  pos = { engine, state, view, env: engine.env(view) };
}, 60000);

const params = (flag: 0 | 1, extra: Partial<Heuristic2Params> = {}): Heuristic2Params => ({ ...DEFAULT_PARAMS2, fixLosFp: flag, ...extra });

function ctxOf(p: Heuristic2Params, p0 = pos): H2Context {
  return { env: p0.env, view: p0.view, side: SIDE, legal: p0.engine.legalActions(p0.state, SIDE), rand: () => 0, p, mem: newMemory(), init: { scenario: scenarioById('sk-s31')!, side: SIDE, engine: p0.engine, seed: 'd0' }, hooks: {} };
}

const losFpLeaf = (): Goal => buildGoalTree(pos.env, SIDE).roots.find((g) => g.verb === 'losFp')!;
const targetHexes = (leaf: Goal): HexId[] => leaf.targets.flatMap((t) => t.hexes).filter((h) => !!statics(pos.env).map.hex(h));
const clear = (from: HexId, to: HexId): boolean => from === to || pos.env.query('los.trace', { from, to }, { clear: true, hindrance: 0, parts: [] }).clear;
/** The smallest distance from `h` to a target hex it sees (Infinity when it sees none). */
const seenDistance = (h: HexId, targets: HexId[]): number => {
  const map = statics(pos.env).map;
  return Math.min(Infinity, ...targets.filter((t) => clear(h, t)).map((t) => map.distance(h, t)));
};
/** MANEUVER stacks of a plan. */
const maneuvers = (plan: TurnPlan): string[] => plan.assignments.filter((a) => a.role === 'maneuver').map((a) => a.stack.key);

describe('[FIX-002] the sk-s31 position', () => {
  it('[FIX-002] has a losFp leaf with 12 FP required, none counted, and stacks of normal range 4 among its own', () => {
    const leaf = losFpLeaf();
    expect(leaf).toBeDefined();
    expect([leaf.current, leaf.required]).toEqual([0, 12]);
    const ranges = ownStacks(pos.env, SIDE).map((s) => stackRange(pos.env, s, DEFAULT_PARAMS2));
    expect(ranges).toContain(4);
  });
});

describe('[FIX-002] goal hexes within the stack normal range', () => {
  it('[FIX-002] a hex 5 away from the target is a goal hex of a range-4 squad with the flag 0 and not with 1', () => {
    const leaf = losFpLeaf();
    const targets = targetHexes(leaf);
    const off = new Set(goalHexesFor(pos.env, SIDE, leaf, params(0), 4));
    const on = new Set(goalHexesFor(pos.env, SIDE, leaf, params(1), 4));
    const five = [...off].filter((h) => seenDistance(h, targets) === 5);
    expect(five.length, 'candidate hexes 5 hexes from the nearest target they see').toBeGreaterThan(0);
    for (const h of five) {
      expect(off.has(h)).toBe(true);
      expect(on.has(h), `${h} is out of normal range 4`).toBe(false);
    }
  });

  it('[FIX-002] with the flag 1 every goal hex of a range-4 stack is within 4 of a target it sees, and none of those is missing', () => {
    const leaf = losFpLeaf();
    const targets = targetHexes(leaf);
    const on = goalHexesFor(pos.env, SIDE, leaf, params(1), 4);
    expect(on.length).toBeGreaterThan(0);
    for (const h of on) expect(seenDistance(h, targets), h).toBeLessThanOrEqual(4);
    // The same set from first principles: map hexes outside the area that see a target within 4.
    const inArea = new Set(targets);
    const expected = [...statics(pos.env).map.hexes()].map((h) => h.id).filter((h) => !inArea.has(h) && seenDistance(h, targets) <= 4).sort();
    expect(on).toEqual(expected);
  });

  it('[FIX-002] a stack of range 6 gets, with the flag 1, the very hexes the flag 0 gives to everyone (6 was the fixed range)', () => {
    const leaf = losFpLeaf();
    expect(goalHexesFor(pos.env, SIDE, leaf, params(1), 6)).toEqual(goalHexesFor(pos.env, SIDE, leaf, params(0)));
  });

  it('[FIX-002] the flag 0 ignores the range: the goal hexes are the range-6 set whatever range is asked', () => {
    const leaf = losFpLeaf();
    const base = goalHexesFor(pos.env, SIDE, leaf, params(0));
    expect(goalHexesFor(pos.env, SIDE, leaf, params(0), 4)).toEqual(base);
    expect(goalHexesFor(pos.env, SIDE, leaf, params(0), 10)).toEqual(base);
  });

  it('[FIX-002] a MANEUVER stack of the plan walks (goal hex) to a hex within ITS OWN normal range of a counted target, with the flag 1', () => {
    const plan = buildTurnPlan(ctxOf(params(1)));
    const targets = targetHexes(losFpLeaf());
    const moving = plan.assignments.filter((a) => a.role === 'maneuver');
    expect(moving.length).toBeGreaterThan(0);
    for (const a of moving) {
      expect(a.goalHex, a.stack.key).not.toBeNull();
      expect(seenDistance(a.goalHex!, targets), `${a.stack.key} -> ${a.goalHex}`).toBeLessThanOrEqual(stackRange(pos.env, a.stack, DEFAULT_PARAMS2));
    }
  });

  it('[FIX-002] the plan goal hexes are the union over the stacks: the largest normal range of the side', () => {
    const leaf = losFpLeaf();
    const plan = buildTurnPlan(ctxOf(params(1)));
    const longest = Math.max(...ownStacks(pos.env, SIDE).filter((s) => !s.broken).map((s) => stackRange(pos.env, s, DEFAULT_PARAMS2)));
    expect(plan.goalHexes).toEqual(goalHexesFor(pos.env, SIDE, leaf, params(1), longest));
  });
});

describe('[FIX-002] demand follows the missing firepower', () => {
  const stack = (i: number, fp: number): StackInfo => ({ key: `s${i}`, units: [`u${i}`], hex: 'xS6', offboard: false, vehicle: null, mf: 4, fp, broken: false });
  const leaf = (current: number, required: number | null): Goal => ({ ...losFpLeaf(), current, required });

  it('[FIX-002] 12 FP missing and every stack bringing 3: 4 stacks with the flag 1', () => {
    const stacks = [1, 2, 3, 4, 5, 6, 7].map((i) => stack(i, 3));
    expect(losFpDemand(stacks, leaf(0, 12), params(1))).toBe(4);
  });

  it('[FIX-002] only the missing part counts: 12 required, 6 already counted, stacks of 3 -> 2', () => {
    const stacks = [1, 2, 3, 4, 5, 6, 7].map((i) => stack(i, 3));
    expect(losFpDemand(stacks, leaf(6, 12), params(1))).toBe(2);
  });

  it('[FIX-002] never fewer than pMinDemand, and never more stacks than there are with firepower; nothing missing, nothing demanded', () => {
    const few = [stack(1, 20), stack(2, 0), { ...stack(3, 5), broken: true }];
    expect(losFpDemand(few, leaf(0, 12), params(1))).toBe(1);
    expect(losFpDemand(few, leaf(0, 12), params(1, { pMinDemand: 3 }))).toBe(3);
    expect(losFpDemand([stack(1, 2), stack(2, 2)], leaf(0, 12), params(1))).toBe(2);
    expect(losFpDemand([stack(1, 3)], leaf(12, 12), params(1))).toBe(0);
    expect(losFpDemand([stack(1, 3)], leaf(0, null), params(1))).toBe(0);
  });

  it('[FIX-002] never fewer than the stacks whose firepower, taken strongest first, covers the missing amount', () => {
    const stacks = [10, 8, 8, 3, 3, 3, 3, 3, 3, 3].map((fp, i) => stack(i, fp));
    // strongest first: 10 + 8 = 18 >= 12 -> 2 stacks; the demand (12 / mean 4.5, rounded up) is 3.
    expect(losFpDemand(stacks, leaf(0, 12), params(1))).toBeGreaterThanOrEqual(2);
    expect(losFpDemand(stacks, leaf(0, 12), params(1))).toBe(3);
  });

  it('[FIX-002] the real position: 3 stacks demanded (12 missing, 10 stacks of 10, 8, 8 and seven of 3 FP: mean 4.5), 5 MANEUVER with pManeuverSurplus 1.5, against 2 with the flag 0', () => {
    const off = buildTurnPlan(ctxOf(params(0)));
    const on = buildTurnPlan(ctxOf(params(1)));
    expect(off.active.chosen).toEqual(['1']);
    expect(on.active.chosen).toEqual(['1']);
    const stacks = ownStacks(pos.env, SIDE).filter((s) => !s.broken);
    expect(stacks.map((s) => s.fp).sort((a, b) => b - a)).toEqual([10, 8, 8, 3, 3, 3, 3, 3, 3, 3]);
    expect(losFpDemand(stacks, losFpLeaf(), params(1))).toBe(3);
    expect(maneuvers(off).length).toBe(2);
    expect(maneuvers(on).length).toBe(5);
  });
});

describe('[FIX-002] the defender is not changed by the flag', () => {
  it('[FIX-002] the defender posture goal hexes against the attacker losFp leaf (sk-s31, Turn 1 defender view) are the same 84 hexes under fixLosFp 0 and 1', async () => {
    const sc = scenarioById('sk-s31')!;
    const def = sc.sides.map((s) => s.side).find((s) => s !== SIDE)!;
    // The defender's view at the first Rally / Prep Fire Phase of Turn 1. The attacker's goal tree is cut to its losFp root, the leaf
    // whose goal hexes the defender reads for its `hold` posture (the unit-cost choice of the active leaf would take the building).
    const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.turn === 1 && (s.phase === 'RPh' || s.phase === 'PFPh') });
    const view = redactState(engine, state, def);
    const env = engine.env(view);
    const tree = buildGoalTree(env, SIDE);
    const opponent = { ...tree, roots: tree.roots.filter((g) => g.verb === 'losFp') };
    expect(opponent.roots.length).toBe(1);
    const run = (p: Heuristic2Params) => {
      const enemies = enemyStacks(env, def, p);
      return defendAssignments(env, def, ownStacks(env, def), opponent, buildThreatMap(env, def, p, enemies), turnBudget(env, def, p), p);
    };
    const off = run(params(0));
    const on = run(params(1));
    expect(off.posture).toBe('hold');
    expect(off.goalHexes.length).toBe(84);
    expect(on.goalHexes).toEqual(off.goalHexes);
    expect(on.posture).toBe(off.posture);
    expect(on.assignments.map((a) => [a.stack.key, a.role, a.goalHex])).toEqual(off.assignments.map((a) => [a.stack.key, a.role, a.goalHex]));
  }, 60000);

  it('[FIX-002] goalHexesFor without a range (the defender reading the attacker goals) is the range-6 set under both flags', () => {
    const leaf = losFpLeaf();
    expect(goalHexesFor(pos.env, SIDE, leaf, params(1))).toEqual(goalHexesFor(pos.env, SIDE, leaf, params(0)));
  });
});

describe('[FIX-002] cases the flag does not change', () => {
  const summary = (plan: TurnPlan): unknown => ({
    chosen: plan.active.chosen,
    goalHexes: plan.goalHexes,
    blockers: plan.blockers,
    assignments: plan.assignments.map((a) => [a.stack.key, a.role, a.goalId, a.goalHex]),
  });

  it('[FIX-002] the flag 0 plan is the unchanged plan (the same under an explicit 0 and the default)', () => {
    expect(summary(buildTurnPlan(ctxOf(params(0))))).toEqual(summary(buildTurnPlan(ctxOf(DEFAULT_PARAMS2))));
  });

  it.each(['sk-s7', 'lma-4', 'sk-s33', 'lma-10'])('[FIX-002] %s (no losFp leaf): the plan is identical under both flags', async (id) => {
    const sc = scenarioById(id)!;
    const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.phase === 'MPh' && s.turn === 1 });
    const side = state.attacker;
    const view = redactState(engine, state, side);
    const mk = (p: Heuristic2Params): H2Context => ({ env: engine.env(view), view, side, legal: engine.legalActions(state, side), rand: () => 0, p, mem: newMemory(), init: { scenario: sc, side, engine, seed: 'd0' }, hooks: {} });
    const off = buildTurnPlan(mk(params(0)));
    expect(off.active.leaves.some((l) => l.verb === 'losFp')).toBe(false);
    expect(summary(buildTurnPlan(mk(params(1))))).toEqual(summary(off));
  }, 60000);
});
