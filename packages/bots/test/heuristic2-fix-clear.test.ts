/**
 * [FIX-006] `fixClearPosture`: a defender against `noGoodOrderEnemyIn` / `clearAreas` (every active attacker leaf has verb `clear`) takes
 * the `hold` posture with the condition's area hexes as goal hexes: a stack outside the area walks to the nearest free area hex that is
 * not exposed beyond `pStopThreat`, stacks inside the area stay. The verbs `afv` and `killCvp` keep the `inPlace` posture; mixed with a
 * `clear` leaf (a ruling: the new behaviour needs EVERY active leaf to be `clear`) the posture is today's. With 0 everything is as before.
 * Position: lma-6 at the Rally Phase of Turn 3, H2 on both seats (seed d0): the German defender has five stacks inside the area (buildings of
 * board U, hexrows I-P) and the Turn 2 reinforcements stand on uJ0, outside it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { scenarioById } from '@asl/content';
import { redactState, statics } from '@asl/rules';
import type { Engine, GameState, HexId, QueryEnv, SideId } from '@asl/engine';
import { heuristic2Bot } from '../src';
import { newMemory } from '../src/heuristic2/context';
import type { H2Context } from '../src/heuristic2/context';
import { defendAssignments } from '../src/heuristic2/defend';
import type { DefendResult } from '../src/heuristic2/defend';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import type { Heuristic2Params } from '../src/heuristic2/params';
import { buildTurnPlan, goalHexesFor, hexDistance } from '../src/heuristic2/plan';
import type { TurnPlan } from '../src/heuristic2/plan';
import { ownStacks } from '../src/heuristic2/roles';
import { buildThreatMap, enemyStacks } from '../src/heuristic2/threat';
import type { ThreatMap } from '../src/heuristic2/threat';
import { turnBudget } from '../src/heuristic2/turns';
import { buildGoalTree } from '../src/heuristic2/vc';
import type { Goal, GoalTree } from '../src/heuristic2/vc';
import { advanceUntil, attackerOf } from './harness';

interface Pos {
  sc: ReturnType<typeof scenarioById>;
  engine: Engine;
  state: GameState;
  def: SideId;
  att: SideId;
  env: QueryEnv;
  view: GameState;
}

const params = (flag: 0 | 1, extra: Partial<Heuristic2Params> = {}): Heuristic2Params => ({ ...DEFAULT_PARAMS2, fixClearPosture: flag, ...extra });

async function position(id: string, until: (s: GameState) => boolean, real = false): Promise<Pos> {
  const sc = scenarioById(id)!;
  const att = attackerOf(sc);
  const def = sc.sides.map((s) => s.side).find((s) => s !== att)!;
  const bots = real ? Object.fromEntries(sc.sides.map((s) => [s.side, heuristic2Bot])) : undefined;
  const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until, bots });
  const view = redactState(engine, state, def);
  return { sc, engine, state, def, att, view, env: engine.env(view) };
}

const run = (pos: Pos, p: Heuristic2Params, opponent?: GoalTree, threat?: ThreatMap): DefendResult => {
  const th = threat ?? buildThreatMap(pos.env, pos.def, p, enemyStacks(pos.env, pos.def, p));
  return defendAssignments(pos.env, pos.def, ownStacks(pos.env, pos.def), opponent ?? buildGoalTree(pos.env, pos.att), th, turnBudget(pos.env, pos.def, p), p);
};
const summary = (r: DefendResult): unknown => ({
  posture: r.posture,
  goalHexes: r.goalHexes,
  extraPenalty: r.extraPenalty,
  assignments: r.assignments.map((a) => [a.stack.key, a.role, a.goalId, a.goalHex, a.path === null ? null : a.path.hexes]),
});

let lma6: Pos;
beforeAll(async () => {
  lma6 = await position('lma-6', (s) => s.turn === 3 && s.phase === 'RPh', true);
}, 120000);

/** The condition's area hexes (all map hexes of its target areas) read from the rules, not from the bot's goal tree. */
const areaOf = (pos: Pos): HexId[] => {
  const map = statics(pos.env).map;
  type Vc = ReturnType<typeof statics>['scenario']['victory'][number];
  const flat = (v: Vc): Vc[] => (v.kind === 'all' || v.kind === 'any' ? v.of.flatMap(flat) : [v]);
  const vcs = statics(pos.env).scenario.victory.filter((v) => v.side === pos.att).flatMap(flat);
  const hexes = vcs.flatMap((v) => (v.kind === 'noGoodOrderEnemyIn' ? v.hexes : v.kind === 'clearAreas' ? v.areas.flatMap((a) => a.hexes) : []));
  return [...new Set(hexes)].filter((h) => !!map.hex(h)).sort();
};
const outside = (pos: Pos) => ownStacks(pos.env, pos.def).filter((s) => !s.offboard && !areaOf(pos).includes(s.hex));
const inside = (pos: Pos) => ownStacks(pos.env, pos.def).filter((s) => !s.offboard && areaOf(pos).includes(s.hex));
const byKey = (r: DefendResult, key: string) => r.assignments.find((a) => a.stack.key === key)!;

describe('[FIX-006] the lma-6 position', () => {
  it('[FIX-006] the attacker has one `clear` leaf; one defender stack stands outside the area and five inside', () => {
    const leaves = buildGoalTree(lma6.env, lma6.att).roots;
    expect(leaves.map((l) => l.verb)).toEqual(['clear']);
    expect(outside(lma6).map((s) => s.hex)).toEqual(['uJ0']);
    expect(inside(lma6).length).toBe(5);
  });

  it('[FIX-006] the area is kept on the Goal: every area hex of the condition, not only the holder hexes of its targets', () => {
    const leaf = buildGoalTree(lma6.env, lma6.att).roots[0]!;
    expect([...(leaf.area ?? [])].sort()).toEqual(areaOf(lma6));
    expect(areaOf(lma6).length).toBeGreaterThan(leaf.targets.length);
  });
});

describe('[FIX-006] reinforcements outside the area', () => {
  it('[FIX-006] flag 0: posture `clear`, every stack holds its own hex, goal hexes are the holder hexes, veto penalty wPreserve', () => {
    const r = run(lma6, params(0));
    expect(r.posture).toBe('clear');
    expect(r.extraPenalty).toBe(DEFAULT_PARAMS2.wPreserve);
    for (const a of r.assignments) expect([a.role, a.goalHex, a.goalId]).toEqual(['hold', a.stack.hex, null]);
    expect(r.goalHexes).toEqual(['uL3', 'uL5', 'uM9', 'uN4', 'uN7']);
  });

  it('[FIX-006] flag 1: the stack on uJ0 has as goal the nearest free, not exposed area hex; the posture is `hold` on the area hexes', () => {
    const p = params(1);
    const r = run(lma6, p);
    expect(r.posture).toBe('hold');
    expect(r.goalHexes).toEqual(areaOf(lma6));
    const s = outside(lma6)[0]!;
    const a = byKey(r, s.key);
    expect([a.role, a.goalId]).toEqual(['hold', null]);
    expect(areaOf(lma6)).toContain(a.goalHex);
    // From first principles: free area hexes (no own stack, no visible enemy), nearest first, ties by id.
    const taken = new Set([...ownStacks(lma6.env, lma6.def).map((x) => x.hex), ...enemyStacks(lma6.env, lma6.def, p).map((x) => x.hex)]);
    const free = areaOf(lma6).filter((h) => !taken.has(h));
    const ranked = free.map((h) => ({ h, d: hexDistance(lma6.env, s.hex, h) })).sort((x, y) => x.d - y.d || (x.h < y.h ? -1 : 1));
    expect(ranked.length).toBeGreaterThan(0);
    expect(a.goalHex).toBe(ranked[0]!.h);
  });

  it('[FIX-006] flag 1: the veto penalty of the clear posture stays (wPreserve)', () => {
    expect(run(lma6, params(1)).extraPenalty).toBe(DEFAULT_PARAMS2.wPreserve);
  });

  it('[FIX-006] flag 1: the plan the bot builds carries the same assignment (buildTurnPlan), with penalty wPreserve and posture `hold`', () => {
    const mk = (p: Heuristic2Params): H2Context => ({ env: lma6.env, view: lma6.view, side: lma6.def, legal: lma6.engine.legalActions(lma6.state, lma6.def), rand: () => 0, p, mem: newMemory(), init: { scenario: lma6.sc!, side: lma6.def, engine: lma6.engine, seed: 'd0' }, hooks: {} });
    const on: TurnPlan = buildTurnPlan(mk(params(1)));
    const off: TurnPlan = buildTurnPlan(mk(params(0)));
    expect(on.posture).toBe('hold');
    expect(off.posture).toBe('clear');
    expect(on.penalty).toBe(off.penalty);
    expect(on.goalHexes).toEqual(areaOf(lma6));
    const s = outside(lma6)[0]!;
    expect(on.assignments.find((a) => a.stack.key === s.key)!.goalHex).not.toBe(s.hex);
  });
});

describe('[FIX-006] stacks inside the area stay', () => {
  it('[FIX-006] every stack inside the area holds its own hex under both flags (the same assignment)', () => {
    const off = run(lma6, params(0));
    const on = run(lma6, params(1));
    for (const s of inside(lma6)) {
      for (const r of [off, on]) expect([byKey(r, s.key).role, byKey(r, s.key).goalHex, byKey(r, s.key).path]).toEqual(['hold', s.hex, null]);
    }
  });
});

describe('[FIX-006] an exposed area hex is not chosen', () => {
  const nearestFree = (p: Heuristic2Params, skip: ReadonlySet<HexId> = new Set()): HexId[] => {
    const s = outside(lma6)[0]!;
    const taken = new Set([...ownStacks(lma6.env, lma6.def).map((x) => x.hex), ...enemyStacks(lma6.env, lma6.def, p).map((x) => x.hex)]);
    return areaOf(lma6)
      .filter((h) => !taken.has(h) && !skip.has(h))
      .map((h) => ({ h, d: hexDistance(lma6.env, s.hex, h) }))
      .sort((x, y) => x.d - y.d || (x.h < y.h ? -1 : 1))
      .map((x) => x.h);
  };

  it('[FIX-006] a hex under heavy fire is skipped for the next nearest one', () => {
    const p = params(1);
    const [first, second] = nearestFree(p);
    const real = buildThreatMap(lma6.env, lma6.def, p, enemyStacks(lma6.env, lma6.def, p));
    const hot: ThreatMap = { at: (h) => (h === first ? 99 : real.at(h)), sources: (h) => real.sources(h) };
    const a = byKey(run(lma6, p, undefined, hot), outside(lma6)[0]!.key);
    expect(a.goalHex).toBe(second);
  });

  it('[FIX-006] when every free area hex is exposed the stack holds its own hex', () => {
    const p = params(1);
    const hot: ThreatMap = { at: (h) => (areaOf(lma6).includes(h) ? 99 : 0), sources: () => [] };
    const s = outside(lma6)[0]!;
    const a = byKey(run(lma6, p, undefined, hot), s.key);
    expect([a.role, a.goalHex]).toEqual(['hold', s.hex]);
  });

  it('[FIX-006] the exposure limit is pStopThreat: a very high one chooses the nearest hex, even a hot one', () => {
    const p = params(1, { pStopThreat: 1e9 });
    const [first] = nearestFree(p);
    const hot: ThreatMap = { at: (h) => (areaOf(lma6).includes(h) ? 99 : 0), sources: () => [] };
    expect(byKey(run(lma6, p, undefined, hot), outside(lma6)[0]!.key).goalHex).toBe(first);
  });
});

describe('[FIX-006] the verbs afv and killCvp, and a mix with clear, keep the `clear` posture', () => {
  const leafOf = (verb: Goal['verb'], base: Goal): Goal => ({ ...base, id: `x.${verb}`, vcKind: verb, verb, targets: [], children: [], area: undefined });
  const treeOf = (pos: Pos, ...roots: Goal[]): GoalTree => ({ side: pos.att, offensive: true, roots, vetoes: [] });

  it.each(['afv', 'killCvp'] as const)('[FIX-006] a lone %s leaf (lma-6 position): posture, assignments and goal hexes are identical under both flags', (verb) => {
    const base = buildGoalTree(lma6.env, lma6.att).roots[0]!;
    const opp = treeOf(lma6, leafOf(verb, base));
    const off = run(lma6, params(0), opp);
    expect(off.posture).toBe('clear');
    expect(off.extraPenalty).toBe(DEFAULT_PARAMS2.wPreserve);
    for (const a of off.assignments) expect([a.role, a.goalHex]).toEqual(['hold', a.stack.hex]);
    expect(summary(run(lma6, params(1), opp))).toEqual(summary(off));
  });

  it('[FIX-006] the real afv condition (demo-armor, Turn 1): identical under both flags', async () => {
    const pos = await position('demo-armor', (s) => s.turn === 1 && (s.phase === 'RPh' || s.phase === 'PFPh'));
    const off = run(pos, params(0));
    expect(off.posture).toBe('clear');
    expect(summary(run(pos, params(1)))).toEqual(summary(off));
  }, 120000);

  it('[FIX-006] ruling: with a `clear` leaf AND an afv leaf active, the new behaviour does not apply (identical under both flags)', () => {
    const base = buildGoalTree(lma6.env, lma6.att).roots[0]!;
    const opp = treeOf(lma6, { ...base, id: 'm', verb: 'all', vcKind: 'all', targets: [], children: [base, leafOf('afv', base)] });
    const off = run(lma6, params(0), opp);
    expect(off.posture).toBe('clear');
    expect(off.assignments.every((a) => a.goalHex === a.stack.hex)).toBe(true);
    expect(summary(run(lma6, params(1), opp))).toEqual(summary(off));
  });
});

describe('[FIX-006] only the clear branch changes', () => {
  it('[FIX-006] a `hold` posture (sk-s18, control leaves) is identical under both flags', async () => {
    const pos = await position('sk-s18', (s) => s.turn === 1 && (s.phase === 'RPh' || s.phase === 'PFPh'));
    const off = run(pos, params(0));
    expect(off.posture).toBe('hold');
    expect(summary(run(pos, params(1)))).toEqual(summary(off));
  }, 120000);

  it('[FIX-006] an `exit` posture (sk-s8) is identical under both flags', async () => {
    const pos = await position('sk-s8', (s) => s.turn === 1 && (s.phase === 'RPh' || s.phase === 'PFPh'));
    const off = run(pos, params(0));
    expect(off.posture).toBe('exit');
    expect(summary(run(pos, params(1)))).toEqual(summary(off));
  }, 120000);

  it('[FIX-006] goalHexesFor of a `clear` leaf (the attacker and the old defender read it) is the holder hexes under both flags', () => {
    const leaf = buildGoalTree(lma6.env, lma6.att).roots[0]!;
    expect(goalHexesFor(lma6.env, lma6.att, leaf, params(0))).toEqual(['uL3', 'uL5', 'uM9', 'uN4', 'uN7']);
    expect(goalHexesFor(lma6.env, lma6.att, leaf, params(1))).toEqual(goalHexesFor(lma6.env, lma6.att, leaf, params(0)));
  });

  it('[FIX-006] the attacker plan (lma-6, Turn 3) is identical under both flags', () => {
    const mk = (p: Heuristic2Params): H2Context => {
      const view = redactState(lma6.engine, lma6.state, lma6.att);
      return { env: lma6.engine.env(view), view, side: lma6.att, legal: lma6.engine.legalActions(lma6.state, lma6.att), rand: () => 0, p, mem: newMemory(), init: { scenario: lma6.sc!, side: lma6.att, engine: lma6.engine, seed: 'd0' }, hooks: {} };
    };
    const sum = (plan: TurnPlan): unknown => ({ chosen: plan.active.chosen, goalHexes: plan.goalHexes, penalty: plan.penalty, posture: plan.posture, assignments: plan.assignments.map((a) => [a.stack.key, a.role, a.goalId, a.goalHex]) });
    const off = buildTurnPlan(mk(params(0)));
    expect(off.posture).toBeNull();
    expect(sum(buildTurnPlan(mk(params(1))))).toEqual(sum(off));
  });
});

describe('[FIX-006] lma-7 (clearAreas)', () => {
  let lma7: Pos;
  beforeAll(async () => {
    lma7 = await position('lma-7', (s) => s.turn === 1 && (s.phase === 'RPh' || s.phase === 'PFPh'));
  }, 120000);

  it('[FIX-006] the leaves are `clear`; the area of the goal is every hex of every area of the conditions', () => {
    const roots = buildGoalTree(lma7.env, lma7.att).roots;
    const leaves = roots.flatMap((r) => (r.children.length > 0 ? r.children : [r])).filter((l) => l.verb === 'clear');
    expect(leaves.length).toBe(2);
    expect([...new Set(leaves.flatMap((l) => l.area ?? []))].sort()).toEqual(areaOf(lma7));
  });

  it('[FIX-006] flag 1: posture `hold` on the area hexes; stacks that stand on holder hexes (inside) stay; flag 0 is the old `clear`', () => {
    const off = run(lma7, params(0));
    const on = run(lma7, params(1));
    expect(off.posture).toBe('clear');
    expect(on.posture).toBe('hold');
    expect(on.goalHexes).toEqual(areaOf(lma7));
    expect(inside(lma7).length).toBe(ownStacks(lma7.env, lma7.def).length);
    for (const a of on.assignments) expect([a.role, a.goalHex]).toEqual(['hold', a.stack.hex]);
  });
});
