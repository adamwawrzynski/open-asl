import { describe, expect, it } from 'vitest';
import { cubeToPixel } from '@asl/engine';
import type { Action, Engine, GameState, HexId, QueryEnv, SideId } from '@asl/engine';
import { newGame, scenarioById } from '@asl/content';
import { iftColumn, moveState, redactState, statics } from '@asl/rules';
import { SEARCH_SCENARIOS } from '../src/search/scenarios';
import { expectedIftSeverity } from '../src/heuristic/fireScore';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import { findPath } from '../src/heuristic2/path';
import { hexDistance } from '../src/heuristic2/plan';
import { ownStacks } from '../src/heuristic2/roles';
import { buildThreatMap, enemyStacks } from '../src/heuristic2/threat';
import {
  ACTION_TYPES,
  CANDIDATE_FEATURE_NAMES,
  CANDIDATE_FEATURE_NAMES_V2,
  CONTEXT_FEATURE_NAMES,
  CONTEXT_FEATURE_NAMES_V2,
  FEATURE_SCHEMA,
  FEATURE_SCHEMA_V2,
  PATH_COST_CAP,
  candidateFeatures,
  candidateFeaturesV2,
  contextFeatures,
  contextFeaturesV2,
  goalHexesOfSide,
} from '../src/imitation';
import { hiddenPiecePosition, positions } from './imitationPositions';
import type { Position } from './imitationPositions';

const V1 = CANDIDATE_FEATURE_NAMES.length;
const C1 = CONTEXT_FEATURE_NAMES.length;
const GROUP_A = [
  'hasPath', 'pathCostEnd', 'pathCostDelta', 'pathTurnsEnd', 'goalReachable', 'stepCos', 'targetThreat', 'targetFirers', 'targetTem', 'temDelta',
  'fireSeverity', 'friendsOnTarget', 'enemiesAdjacent', 'targetX', 'targetY', 'startX', 'startY',
];
const GROUP_B = ['pinnedShare', 'brokenShare', 'leaderPresent', 'stackSize', 'mfLeft'];
const GROUP_C = ['nOwnMovable', 'nEnemyVisible', 'frontDist', 'turnsLeft', 'victoryFrac'];

const cIdx = (name: string): number => {
  const i = CANDIDATE_FEATURE_NAMES_V2.indexOf(name);
  if (i < 0) throw new Error(`no candidate feature ${name}`);
  return i;
};
const at = (x: number[], name: string): number => x[cIdx(name)]!;
const cf2 = (view: GameState, a: Record<string, unknown>, side: SideId, engine: Engine): number[] =>
  candidateFeaturesV2(view, { side, decisionId: 'd0', ...a } as Action, side, engine).numeric;

/** The positions of a scenario, played once per test file. */
const CACHE = new Map<string, Promise<Position[]>>();
const positionsOf = (id: string, n = 30, stepCap?: number): Promise<Position[]> => {
  const key = `${id}|${n}|${stepCap ?? ''}`;
  let hit = CACHE.get(key);
  if (!hit) {
    hit = positions(id, n, stepCap === undefined ? {} : { stepCap });
    CACHE.set(key, hit);
  }
  return hit;
};

/** Recursively freezes a value (the purity test proves nothing is written). */
function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v as Record<string, unknown>)) deepFreeze(x);
  }
  return v;
}

/** An engine whose `move.cost` is made `Infinity` for the entered hexes `blocked` says (the rest of the rules is untouched). */
function walledEngine(engine: Engine, blocked: (env: QueryEnv, to: HexId) => boolean): Engine {
  return {
    env: (v: GameState) => {
      const e = engine.env(v);
      return {
        ...e,
        query: (name: string, ctx: Record<string, unknown>, base: unknown) =>
          name === 'move.cost' && typeof ctx['to'] === 'string' && blocked(e, ctx['to']) ? Infinity : (e.query as (n: string, c: unknown, b: unknown) => unknown)(name, ctx, base),
      };
    },
  } as unknown as Engine;
}

/** An engine whose `move.cost` and `unit.mf` are multiplied by `k` (the path costs of the field then exceed `PATH_COST_CAP` after a few hexes). */
function inflatedEngine(engine: Engine, k: number): Engine {
  return {
    env: (v: GameState) => {
      const e = engine.env(v);
      return {
        ...e,
        query: (name: string, ctx: Record<string, unknown>, base: unknown) => {
          const r = (e.query as (n: string, c: unknown, b: unknown) => unknown)(name, ctx, base);
          return (name === 'move.cost' || name === 'unit.mf') && typeof r === 'number' && Number.isFinite(r) ? r * k : r;
        },
      };
    },
  } as unknown as Engine;
}

/**
 * A copy of the view of `p` with an enemy piece (a clone of a visible one) on every hex that borders a goal hex without being one: the
 * goal hexes can then be entered only from enemy-held hexes, which `findPath` never enters. Undefined when the position has no mover,
 * no goal or no enemy infantry to clone, or the mover stands in the ring.
 */
function ringedView(p: Position): GameState | undefined {
  const env = p.engine.env(p.view);
  const { map, counters } = statics(env);
  const goals = goalHexesOfSide(env, p.side);
  const mover = [...(moveState(env)?.units ?? [])][0];
  const template = Object.values(p.view.pieces).find((q) => q.side !== p.side && q.loc.kind === 'hex' && ['squad', 'hs', 'crew'].includes(counters[q.defId]?.kind ?? ''));
  if (goals.length === 0 || mover === undefined || !template) return undefined;
  const start = (p.view.pieces[mover]!.loc as { hex: HexId }).hex;
  const goalSet = new Set(goals);
  const ring = new Set<HexId>();
  for (const g of goals) for (const n of map.neighbors(g)) if (map.hex(n) && !goalSet.has(n)) ring.add(n);
  if (ring.has(start) || goalSet.has(start)) return undefined;
  const pieces = { ...p.view.pieces };
  [...ring].sort().forEach((h, i) => {
    const id = `ring.${i}`;
    pieces[id] = { ...template, id, loc: { kind: 'hex', hex: h } };
  });
  return { ...p.view, pieces };
}

/**
 * The schema 2 path entries of every legal step of `p` (featurised in `view` with `engine`) against the real `findPath` run on the env of the
 * same `engine` and `view`. Returns what was seen: steps, reachable ones, unreachable ones (the oracle says `reachable: false`) and capped ones
 * (reachable with a cost above `PATH_COST_CAP`).
 */
function compareWithFindPath(p: Position, view: GameState, engine: Engine, exactTurns = true): { steps: number; reachable: number; unreachable: number; capped: number; turnTies: number } {
  const seen = { steps: 0, reachable: 0, unreachable: 0, capped: 0, turnTies: 0 };
  const env = engine.env(view);
  const goals = goalHexesOfSide(env, p.side);
  const units = [...(moveState(env)?.units ?? [])].sort();
  if (goals.length === 0 || units.length === 0) return seen;
  const enemies = enemyStacks(env, p.side, DEFAULT_PARAMS2);
  const threat = buildThreatMap(env, p.side, DEFAULT_PARAMS2, enemies);
  const start = (view.pieces[units[0]!]!.loc as { hex: HexId }).hex;
  const pathOf = (from: HexId) => findPath(env, p.side, { units, from, goals, threat, enemies }, DEFAULT_PARAMS2);
  const cap = (x: number): number => Math.min(PATH_COST_CAP, x);
  const s = pathOf(start);
  for (const a of stepsOf(p)) {
    const f = cf2(view, a as Record<string, unknown>, p.side, engine);
    const e = pathOf(a['to'] as HexId);
    expect(at(f, 'hasPath')).toBe(1);
    expect(at(f, 'goalReachable')).toBe(e.reachable ? 1 : 0);
    expect(at(f, 'pathCostEnd')).toBeCloseTo(cap(e.cost), 9);
    expect(at(f, 'pathCostDelta')).toBeCloseTo(cap(s.cost) - cap(e.cost), 9);
    if (exactTurns) expect(at(f, 'pathTurnsEnd')).toBe(cap(e.turnsNeeded));
    else if (at(f, 'pathTurnsEnd') !== cap(e.turnsNeeded)) {
      // Two paths of EXACTLY equal cost but different MF (the cloned enemies of the synthetic views make the exposure symmetrical): both are
      // cheapest paths and `findPath` and the backwards field keep a different one. The cost is equal (asserted above), the turns differ by one.
      expect(Math.abs(at(f, 'pathTurnsEnd') - cap(e.turnsNeeded))).toBe(1);
      seen.turnTies++;
    }
    for (const v of f) expect(Number.isFinite(v)).toBe(true);
    seen.steps++;
    if (e.reachable) seen.reachable++;
    else seen.unreachable++;
    if (e.reachable && e.cost > PATH_COST_CAP) seen.capped++;
  }
  return seen;
}

/** The legal `move.step` actions of a position with an end hex on the map. */
const stepsOf = (p: Position): Action[] => {
  const { map } = statics(p.engine.env(p.view));
  return p.legal.filter((a) => a.type === 'move.step' && typeof a['to'] === 'string' && !!map.hex(a['to']));
};

describe('[IMF-001] schema 2 vocabulary', () => {
  it('[IMF-001] FEATURE_SCHEMA stays 1, FEATURE_SCHEMA_V2 is 2 and PATH_COST_CAP is 99', () => {
    expect(FEATURE_SCHEMA).toBe(1);
    expect(FEATURE_SCHEMA_V2).toBe(2);
    expect(PATH_COST_CAP).toBe(99);
  });

  it('[IMF-001] the name lists append the new entries to the schema 1 lists in the order of the specification, without duplicates', () => {
    expect(V1).toBe(11);
    expect(C1).toBe(47);
    expect(CANDIDATE_FEATURE_NAMES_V2.slice(0, V1)).toEqual([...CANDIDATE_FEATURE_NAMES]);
    expect(CANDIDATE_FEATURE_NAMES_V2.slice(V1)).toEqual([...GROUP_A, ...GROUP_B]);
    expect(CONTEXT_FEATURE_NAMES_V2.slice(0, C1)).toEqual([...CONTEXT_FEATURE_NAMES]);
    expect(CONTEXT_FEATURE_NAMES_V2.slice(C1)).toEqual(GROUP_C);
    expect(new Set(CANDIDATE_FEATURE_NAMES_V2).size).toBe(CANDIDATE_FEATURE_NAMES_V2.length);
    expect(new Set(CONTEXT_FEATURE_NAMES_V2).size).toBe(CONTEXT_FEATURE_NAMES_V2.length);
  });
});

describe('[IMF-001] superset of schema 1', () => {
  for (const id of ['sk-s7', 'lma-6']) {
    it(`[IMF-001] superset: the first 11 candidate and 47 context entries equal the schema 1 vectors on 30 positions of ${id}`, async () => {
      const ps = await positionsOf(id);
      expect(ps).toHaveLength(30);
      let actions = 0;
      for (const p of ps) {
        const ctx1 = contextFeatures(p.view, p.side, p.engine);
        const ctx2 = contextFeaturesV2(p.view, p.side, p.engine);
        expect(ctx2.slice(0, C1)).toEqual(ctx1);
        for (const a of p.legal) {
          const f1 = candidateFeatures(p.view, a, p.side, p.engine);
          const f2 = candidateFeaturesV2(p.view, a, p.side, p.engine);
          expect(f2.typeIndex).toBe(f1.typeIndex);
          expect(f2.numeric.slice(0, V1)).toEqual(f1.numeric);
          actions++;
        }
      }
      expect(actions).toBeGreaterThan(60);
    }, 180_000);
  }
});

describe('[IMF-001] shape and finiteness', () => {
  for (const id of ['sk-s7', 'lma-6']) {
    it(`[IMF-001] shape and finiteness: every legal action of 30 positions of ${id}`, async () => {
      const ps = await positionsOf(id);
      let actions = 0;
      let withPath = 0;
      for (const p of ps) {
        const ctx = contextFeaturesV2(p.view, p.side, p.engine);
        expect(ctx).toHaveLength(CONTEXT_FEATURE_NAMES_V2.length);
        for (const v of ctx) expect(Number.isFinite(v)).toBe(true);
        for (const a of p.legal) {
          const f = candidateFeaturesV2(p.view, a, p.side, p.engine);
          expect(f.numeric).toHaveLength(CANDIDATE_FEATURE_NAMES_V2.length);
          for (const v of f.numeric) expect(Number.isFinite(v)).toBe(true);
          expect(Number.isInteger(f.typeIndex)).toBe(true);
          expect(f.typeIndex).toBeGreaterThanOrEqual(0);
          expect(f.typeIndex).toBeLessThan(ACTION_TYPES.length);
          expect(at(f.numeric, 'unknownPiece')).toBe(0);
          // the new entries stay in their documented ranges
          for (const n of ['hasPath', 'goalReachable']) expect([0, 1]).toContain(at(f.numeric, n));
          for (const n of ['pathCostEnd', 'pathTurnsEnd']) {
            expect(at(f.numeric, n)).toBeGreaterThanOrEqual(0);
            expect(at(f.numeric, n)).toBeLessThanOrEqual(PATH_COST_CAP);
          }
          expect(Math.abs(at(f.numeric, 'pathCostDelta'))).toBeLessThanOrEqual(PATH_COST_CAP);
          expect(Math.abs(at(f.numeric, 'stepCos'))).toBeLessThanOrEqual(1 + 1e-9);
          for (const n of ['targetX', 'targetY', 'startX', 'startY']) {
            expect(at(f.numeric, n)).toBeGreaterThanOrEqual(0);
            expect(at(f.numeric, n)).toBeLessThanOrEqual(1);
          }
          for (const n of ['targetThreat', 'targetFirers', 'fireSeverity', 'friendsOnTarget', 'enemiesAdjacent']) expect(at(f.numeric, n)).toBeGreaterThanOrEqual(0);
          if (at(f.numeric, 'hasPath') === 1) withPath++;
          actions++;
        }
      }
      expect(actions).toBeGreaterThan(60);
      expect(withPath).toBeGreaterThan(10);
    }, 180_000);
  }
});

describe('[IMF-001] type index', () => {
  it('[IMF-001] unknown type: an action type that is not in ACTION_TYPES has index 0 and no error is raised', async () => {
    const [p] = await positionsOf('sk-s7', 1);
    const f = candidateFeaturesV2(p!.view, { type: 'no.such.type', side: p!.side, decisionId: 'd0' } as Action, p!.side, p!.engine);
    expect(f.typeIndex).toBe(0);
    expect(f.numeric).toHaveLength(CANDIDATE_FEATURE_NAMES_V2.length);
    for (const v of f.numeric) expect(Number.isFinite(v)).toBe(true);
  }, 60_000);
});

describe('[IMF-001] path features of a step', () => {
  it('[IMF-001] the cost field equals findPath: pathCostEnd, pathCostDelta, pathTurnsEnd and goalReachable of every step of 30 positions of two scenarios', async () => {
    let checked = 0;
    let reachable = 0;
    for (const id of ['sk-s7', 'lma-6']) {
      for (const p of await positionsOf(id)) {
        const env = p.engine.env(p.view);
        const goals = goalHexesOfSide(env, p.side);
        if (goals.length === 0) continue;
        const enemies = enemyStacks(env, p.side, DEFAULT_PARAMS2);
        const threat = buildThreatMap(env, p.side, DEFAULT_PARAMS2, enemies);
        const units = [...(moveState(env)?.units ?? [])].sort();
        if (units.length === 0) continue;
        const start = (p.view.pieces[units[0]!]!.loc as { hex: HexId }).hex;
        const pathOf = (from: HexId) => findPath(env, p.side, { units, from, goals, threat, enemies }, DEFAULT_PARAMS2);
        for (const a of stepsOf(p)) {
          const f = cf2(p.view, a as Record<string, unknown>, p.side, p.engine);
          const e = pathOf(a['to'] as HexId);
          const s = pathOf(start);
          const cap = (x: number): number => Math.min(PATH_COST_CAP, x);
          expect(at(f, 'hasPath')).toBe(1);
          expect(at(f, 'goalReachable')).toBe(e.reachable ? 1 : 0);
          expect(at(f, 'pathCostEnd')).toBeCloseTo(cap(e.cost), 9);
          expect(at(f, 'pathCostDelta')).toBeCloseTo(cap(s.cost) - cap(e.cost), 9);
          expect(at(f, 'pathTurnsEnd')).toBe(cap(e.turnsNeeded));
          checked++;
          if (e.reachable) reachable++;
        }
      }
    }
    expect(checked).toBeGreaterThan(40);
    expect(reachable).toBeGreaterThan(20);
  }, 240_000);

  it('[IMF-001] path cost separates steps that tie on progress: equal progress, different pathCostEnd, the step on the cheaper path scores lower', async () => {
    let found: { p: Position; a: Action; b: Action } | undefined;
    for (const id of ['sk-s7', 'lma-6']) {
      for (const p of await positionsOf(id)) {
        const steps = stepsOf(p).map((a) => ({ a, f: cf2(p.view, a as Record<string, unknown>, p.side, p.engine) }));
        for (const x of steps) {
          for (const y of steps) {
            if (at(x.f, 'hasPath') !== 1 || at(y.f, 'hasPath') !== 1) continue;
            if (at(x.f, 'progress') === at(y.f, 'progress') && at(x.f, 'pathCostEnd') + 0.5 < at(y.f, 'pathCostEnd') && !found) found = { p, a: x.a, b: y.a };
          }
        }
      }
    }
    expect(found).toBeDefined();
    const { p, a, b } = found!;
    const fa = cf2(p.view, a as Record<string, unknown>, p.side, p.engine);
    const fb = cf2(p.view, b as Record<string, unknown>, p.side, p.engine);
    expect(at(fa, 'progress')).toBe(at(fb, 'progress'));
    expect(at(fa, 'pathCostEnd')).toBeLessThan(at(fb, 'pathCostEnd'));
    expect(at(fa, 'pathCostDelta')).toBeGreaterThan(at(fb, 'pathCostDelta'));
    // the same order as the planner's own path cost from the two end hexes
    const env = p.engine.env(p.view);
    const goals = goalHexesOfSide(env, p.side);
    const enemies = enemyStacks(env, p.side, DEFAULT_PARAMS2);
    const threat = buildThreatMap(env, p.side, DEFAULT_PARAMS2, enemies);
    const units = [...(moveState(env)?.units ?? [])].sort();
    const cost = (h: HexId): number => findPath(env, p.side, { units, from: h, goals, threat, enemies }, DEFAULT_PARAMS2).cost;
    expect(cost(a['to'] as HexId)).toBeLessThan(cost(b['to'] as HexId));
  }, 240_000);

  it('[IMF-001] the cost field equals findPath also where the goal is unreachable or the cost is capped: goals behind enemy-held hexes, impassable goal hexes, costs above PATH_COST_CAP', async () => {
    const seen = { ring: 0, wall: 0, capped: 0, steps: 0, ties: 0 };
    for (const id of ['sk-s7', 'lma-6']) {
      for (const p of await positionsOf(id)) {
        // enemy-blocked: every hex that borders a goal hex holds an enemy stack, so no goal can be entered (findPath refuses to enter them)
        const ringed = ringedView(p);
        if (ringed) {
          const r = compareWithFindPath(p, ringed, p.engine, false);
          seen.ring += r.unreachable;
          seen.steps += r.steps;
          seen.ties += r.turnTies;
        }
        // impassable: no goal hex can be entered at all
        const goals = new Set(goalHexesOfSide(p.engine.env(p.view), p.side));
        if (goals.size > 0) {
          const r = compareWithFindPath(p, p.view, walledEngine(p.engine, (_e, to) => goals.has(to)), false);
          seen.wall += r.unreachable;
          seen.steps += r.steps;
          seen.ties += r.turnTies;
        }
        // capped: reachable, but dearer than the cap
        const r = compareWithFindPath(p, p.view, inflatedEngine(p.engine, 40), false);
        seen.capped += r.capped;
        seen.steps += r.steps;
        seen.ties += r.turnTies;
      }
    }
    expect(seen.ring).toBeGreaterThan(0);
    expect(seen.wall).toBeGreaterThan(0);
    expect(seen.capped).toBeGreaterThan(0);
    expect(seen.steps).toBeGreaterThan(100);
    // exact-cost ties with a different MF are rare even in these synthetic views
    expect(seen.ties).toBeLessThanOrEqual(seen.steps * 0.02);
  }, 300_000);

  it('[IMF-001] a wall between the stack and its goal: two steps one hex closer in a straight line with equal progress get different pathCostEnd, lower for the step next to the gap', async () => {
    let found: { p: Position; engine: Engine; a: Action; b: Action; goals: HexId[]; fa: number[]; fb: number[] } | undefined;
    let tried = 0;
    for (const id of ['sk-s7', 'lma-6']) {
      for (const p of await positionsOf(id)) {
        if (found) break;
        const env = p.engine.env(p.view);
        const { map } = statics(env);
        const goals = goalHexesOfSide(env, p.side);
        const mover = [...(moveState(env)?.units ?? [])][0];
        if (goals.length === 0 || mover === undefined) continue;
        const start = (p.view.pieces[mover]!.loc as { hex: HexId }).hex;
        const dist = (h: HexId): number => Math.min(...goals.map((g) => hexDistance(env, h, g)));
        const dStart = dist(start);
        if (dStart < 3) continue;
        // the ring of hexes at distance k from the goal set separates the start from every goal; hexes at k + 1 are its outer side
        const k = dStart - 2;
        const closer = stepsOf(p).filter((a) => dist(a['to'] as HexId) === dStart - 1);
        for (const a of closer) {
          for (const b of closer) {
            if (a === b || found) continue;
            const gaps = map.neighbors(a['to'] as HexId).filter((h) => !!map.hex(h) && dist(h) === k && !map.neighbors(b['to'] as HexId).includes(h));
            if (gaps.length === 0) continue;
            const gap = gaps[0]!;
            const engine = walledEngine(p.engine, (_e, to) => !!map.hex(to) && dist(to) === k && to !== gap);
            const fa = cf2(p.view, a as Record<string, unknown>, p.side, engine);
            const fb = cf2(p.view, b as Record<string, unknown>, p.side, engine);
            tried++;
            if (at(fa, 'progress') === at(fb, 'progress') && at(fa, 'goalReachable') === 1 && at(fb, 'goalReachable') === 1) found = { p, engine, a, b, goals, fa, fb };
          }
        }
      }
    }
    expect(tried).toBeGreaterThan(0);
    expect(found).toBeDefined();
    const { p, engine, a, b, goals, fa, fb } = found!;
    const env = p.engine.env(p.view);
    const dist = (h: HexId): number => Math.min(...goals.map((g) => hexDistance(env, h, g)));
    const mover = [...(moveState(env)?.units ?? [])][0]!;
    const start = (p.view.pieces[mover]!.loc as { hex: HexId }).hex;
    // both steps are one hex closer in a straight line and tie on progress ...
    expect(dist(a['to'] as HexId)).toBe(dist(start) - 1);
    expect(dist(b['to'] as HexId)).toBe(dist(start) - 1);
    expect(at(fa, 'progress')).toBe(at(fb, 'progress'));
    // ... but the wall makes the step next to the gap cheaper, and the real findPath says the same
    expect(at(fa, 'pathCostEnd')).toBeLessThan(at(fb, 'pathCostEnd'));
    expect(at(fa, 'pathCostDelta')).toBeGreaterThan(at(fb, 'pathCostDelta'));
    const wenv = engine.env(p.view);
    const enemies = enemyStacks(wenv, p.side, DEFAULT_PARAMS2);
    const threat = buildThreatMap(wenv, p.side, DEFAULT_PARAMS2, enemies);
    const units = [mover];
    const wall = (h: HexId) => findPath(wenv, p.side, { units: [...(moveState(wenv)?.units ?? units)].sort(), from: h, goals: goalHexesOfSide(wenv, p.side), threat, enemies }, DEFAULT_PARAMS2);
    expect(wall(a['to'] as HexId).cost).toBeLessThan(wall(b['to'] as HexId).cost);
    expect(at(fa, 'pathCostEnd')).toBeCloseTo(Math.min(PATH_COST_CAP, wall(a['to'] as HexId).cost), 9);
    expect(at(fb, 'pathCostEnd')).toBeCloseTo(Math.min(PATH_COST_CAP, wall(b['to'] as HexId).cost), 9);
  }, 300_000);

  it('[IMF-001] unreachable goal: goalReachable 0, pathCostEnd and pathTurnsEnd at PATH_COST_CAP, pathCostDelta 0 and nothing infinite or NaN', async () => {
    const ps = await positionsOf('sk-s7');
    let checked = 0;
    for (const p of ps) {
      const env = p.engine.env(p.view);
      const goals = new Set(goalHexesOfSide(env, p.side));
      if (goals.size === 0 || stepsOf(p).length === 0) continue;
      const mover = [...(moveState(env)?.units ?? [])][0];
      if (mover === undefined || goals.has((p.view.pieces[mover]!.loc as { hex: HexId }).hex)) continue;
      // no hex of the goal can be entered: from any hex that is not itself a goal hex no path leads to one
      const engine = walledEngine(p.engine, (_e, to) => goals.has(to));
      for (const a of stepsOf(p)) {
        const f = cf2(p.view, a as Record<string, unknown>, p.side, engine);
        for (const v of f) expect(Number.isFinite(v)).toBe(true);
        expect(at(f, 'hasPath')).toBe(1);
        if (goals.has(a['to'] as string)) continue;
        expect(at(f, 'goalReachable')).toBe(0);
        expect(at(f, 'pathCostEnd')).toBe(PATH_COST_CAP);
        expect(at(f, 'pathTurnsEnd')).toBe(PATH_COST_CAP);
        expect(at(f, 'pathCostDelta')).toBe(0);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(5);
  }, 180_000);

  it('[IMF-001] an action without an end or target hex has hasPath 0 and every group A entry 0', async () => {
    const [p] = await positionsOf('sk-s7', 1);
    const f = cf2(p!.view, { type: 'endPhase' }, p!.side, p!.engine);
    for (const n of GROUP_A) expect(at(f, n)).toBe(0);
  }, 60_000);

  it('[IMF-001] stepCos is the cosine of the step vector and the vector to the nearest goal hex in map coordinates, 0 for a non-step and for a null step', async () => {
    let checked = 0;
    let signs = new Set<number>();
    for (const id of ['sk-s7', 'lma-6']) {
      for (const p of await positionsOf(id)) {
        const env = p.engine.env(p.view);
        const { map } = statics(env);
        const goals = goalHexesOfSide(env, p.side);
        const units = [...(moveState(env)?.units ?? [])];
        if (goals.length === 0 || units.length === 0) continue;
        const start = (p.view.pieces[units[0]!]!.loc as { hex: HexId }).hex;
        const xy = (h: HexId) => cubeToPixel(map.hex(h)!.cube, 1);
        const goal = goals.reduce((best, g) => (hexDistance(env, start, g) < hexDistance(env, start, best) ? g : best), goals[0]!);
        for (const a of stepsOf(p)) {
          const to = a['to'] as HexId;
          const [s, e, g] = [xy(start), xy(to), xy(goal)];
          const u = [e.x - s.x, e.y - s.y];
          const v = [g.x - s.x, g.y - s.y];
          const nu = Math.hypot(u[0]!, u[1]!);
          const nv = Math.hypot(v[0]!, v[1]!);
          const expected = nu === 0 || nv === 0 ? 0 : (u[0]! * v[0]! + u[1]! * v[1]!) / (nu * nv);
          const f = cf2(p.view, a as Record<string, unknown>, p.side, p.engine);
          expect(at(f, 'stepCos')).toBeCloseTo(expected, 9);
          signs.add(Math.sign(Math.round(expected * 1e6)));
          checked++;
        }
        // a fire action is not a step
        const fire = cf2(p.view, { type: 'fire', decl: { units, sw: [], target: goal } }, p.side, p.engine);
        expect(at(fire, 'stepCos')).toBe(0);
      }
    }
    expect(checked).toBeGreaterThan(20);
    expect(signs.size).toBeGreaterThan(1);
  }, 240_000);
});

describe('[IMF-001] target features', () => {
  it('[IMF-001] threat and terrain of the target hex: a step into a hex in an enemy stack LOS has a larger targetThreat and more targetFirers than one into a hex without a firer, targetTem and temDelta equal the rules modifiers', async () => {
    let pairs = 0;
    let temDiffers = 0;
    for (const id of ['sk-s7', 'lma-6']) {
      for (const p of await positionsOf(id)) {
        const env = p.engine.env(p.view);
        const enemies = enemyStacks(env, p.side, DEFAULT_PARAMS2);
        const threat = buildThreatMap(env, p.side, DEFAULT_PARAMS2, enemies);
        const units = [...(moveState(env)?.units ?? [])];
        if (units.length === 0) continue;
        const start = (p.view.pieces[units[0]!]!.loc as { hex: HexId }).hex;
        const temOf = (h: HexId): number => env.query('hex.tem', { hex: h }, 0);
        const steps = stepsOf(p).map((a) => ({ a, to: a['to'] as HexId, f: cf2(p.view, a as Record<string, unknown>, p.side, p.engine) }));
        for (const s of steps) {
          expect(at(s.f, 'targetThreat')).toBeCloseTo(threat.at(s.to), 9);
          expect(at(s.f, 'targetFirers')).toBe(threat.sources(s.to).length);
          expect(at(s.f, 'targetTem')).toBe(temOf(s.to));
          expect(at(s.f, 'temDelta')).toBe(temOf(s.to) - temOf(start));
        }
        const hot = steps.find((s) => threat.sources(s.to).length > 0);
        const cold = steps.find((s) => threat.sources(s.to).length === 0);
        if (!hot || !cold) continue;
        expect(at(hot.f, 'targetThreat')).toBeGreaterThan(at(cold.f, 'targetThreat'));
        expect(at(hot.f, 'targetFirers')).toBeGreaterThan(at(cold.f, 'targetFirers'));
        pairs++;
        if (temOf(hot.to) !== temOf(cold.to)) temDiffers++;
      }
    }
    expect(pairs).toBeGreaterThan(0);
    expect(temDiffers).toBeGreaterThan(0);
  }, 240_000);

  it('[IMF-001] targetTem and temDelta are 0 for a target off the map and when no hex is named', async () => {
    const [p] = await positionsOf('sk-s7', 1);
    const unit = Object.values(p!.view.pieces).find((q) => q.side === p!.side && q.loc.kind === 'hex')!;
    const f = cf2(p!.view, { type: 'fire', decl: { units: [unit.id], sw: [], target: 'zZ99' } }, p!.side, p!.engine);
    for (const n of ['targetTem', 'temDelta', 'targetThreat', 'targetFirers', 'fireSeverity', 'targetX', 'targetY', 'friendsOnTarget', 'enemiesAdjacent']) expect(at(f, n)).toBe(0);
    const g = cf2(p!.view, { type: 'endPhase' }, p!.side, p!.engine);
    for (const n of ['targetTem', 'temDelta', 'targetX', 'targetY', 'startX', 'startY']) expect(at(g, n)).toBe(0);
  }, 60_000);

  it('[IMF-001] fireSeverity: the expected IFT severity of the shot firepower at its range against the TEM of the target, 0 for another action', async () => {
    let checked = 0;
    let positive = 0;
    for (const id of ['sk-s7', 'lma-6']) {
      for (const p of await positionsOf(id)) {
        const env = p.engine.env(p.view);
        const { map, counters } = statics(env);
        const enemies = Object.values(p.view.pieces).filter((q) => q.side !== p.side && q.loc.kind === 'hex' && map.hex(q.loc.hex));
        const mine = Object.values(p.view.pieces).filter((q) => q.side === p.side && q.loc.kind === 'hex' && (counters[q.defId]?.kind === 'squad' || counters[q.defId]?.kind === 'hs'));
        for (const m of mine) {
          for (const e of enemies) {
            const from = (m.loc as { hex: HexId }).hex;
            const target = (e.loc as { hex: HexId }).hex;
            const d = hexDistance(env, from, target);
            const def = counters[m.defId] as { fp: number; range: number };
            const fp = d <= def.range ? def.fp : d <= 2 * def.range ? def.fp / 2 : 0;
            const expected = expectedIftSeverity(env, fp > 0 ? iftColumn(env, fp) : null, env.query('hex.tem', { hex: target }, 0));
            for (const type of ['fire', 'defFire']) {
              const f = cf2(p.view, { type, decl: { units: [m.id], sw: [], target } }, p.side, p.engine);
              expect(at(f, 'fireSeverity')).toBeCloseTo(expected, 9);
              checked++;
              if (expected > 0) positive++;
            }
            // the same hex as a step target is no shot
            expect(at(cf2(p.view, { type: 'rout.step', unit: m.id, to: target }, p.side, p.engine), 'fireSeverity')).toBe(0);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
    expect(positive).toBeGreaterThan(0);
  }, 240_000);

  it('[IMF-001] friendsOnTarget counts own pieces on the target hex (weapons excluded) and enemiesAdjacent the enemy pieces on the six hexes around it', async () => {
    let own = 0;
    let adj = 0;
    for (const id of ['sk-s7', 'lma-6']) {
      for (const p of await positionsOf(id)) {
        const env = p.engine.env(p.view);
        const { map, counters } = statics(env);
        const count = (h: HexId, mineSide: boolean): number =>
          Object.values(p.view.pieces).filter((q) => (q.side === p.side) === mineSide && q.loc.kind === 'hex' && q.loc.hex === h && counters[q.defId]?.kind !== 'sw').length;
        const hexes = new Set<HexId>();
        for (const q of Object.values(p.view.pieces)) if (q.loc.kind === 'hex' && map.hex(q.loc.hex)) hexes.add(q.loc.hex);
        const unit = Object.values(p.view.pieces).find((q) => q.side === p.side && q.loc.kind === 'hex');
        if (!unit) continue;
        for (const h of hexes) {
          const f = cf2(p.view, { type: 'fire', decl: { units: [unit.id], sw: [], target: h } }, p.side, p.engine);
          const friends = count(h, true);
          const around = map.neighbors(h).filter((n) => map.hex(n)).reduce((s, n) => s + count(n, false), 0);
          expect(at(f, 'friendsOnTarget')).toBe(friends);
          expect(at(f, 'enemiesAdjacent')).toBe(around);
          if (friends > 0) own++;
          if (around > 0) adj++;
        }
      }
    }
    expect(own).toBeGreaterThan(0);
    expect(adj).toBeGreaterThan(0);
  }, 240_000);

  it('[IMF-001] coordinates: the target and the start hex in map coordinates over the map extent, in [0, 1], 0 when absent', async () => {
    let checked = 0;
    for (const id of ['sk-s7', 'lma-6']) {
      const ps = await positionsOf(id);
      const env0 = ps[0]!.engine.env(ps[0]!.view);
      const { map } = statics(env0);
      const pts = [...map.hexes()].map((h) => ({ id: h.id, ...cubeToPixel(h.cube, 1) }));
      const minX = Math.min(...pts.map((q) => q.x));
      const maxX = Math.max(...pts.map((q) => q.x));
      const minY = Math.min(...pts.map((q) => q.y));
      const maxY = Math.max(...pts.map((q) => q.y));
      const norm = (h: HexId): [number, number] => {
        const q = pts.find((z) => z.id === h)!;
        return [(q.x - minX) / (maxX - minX), (q.y - minY) / (maxY - minY)];
      };
      for (const p of ps) {
        const units = [...(moveState(p.engine.env(p.view))?.units ?? [])];
        if (units.length === 0) continue;
        const start = (p.view.pieces[units[0]!]!.loc as { hex: HexId }).hex;
        for (const a of stepsOf(p)) {
          const f = cf2(p.view, a as Record<string, unknown>, p.side, p.engine);
          const [tx, ty] = norm(a['to'] as HexId);
          const [sx, sy] = norm(start);
          expect(at(f, 'targetX')).toBeCloseTo(tx, 9);
          expect(at(f, 'targetY')).toBeCloseTo(ty, 9);
          expect(at(f, 'startX')).toBeCloseTo(sx, 9);
          expect(at(f, 'startY')).toBeCloseTo(sy, 9);
          checked++;
        }
      }
      // the extreme hexes of the map reach 0 and 1
      const far = pts.reduce((b, q) => (q.x > b.x ? q : b), pts[0]!);
      const pe = ps.find((q) => Object.values(q.view.pieces).some((z) => z.side === q.side && z.loc.kind === 'hex'))!;
      const unit = Object.values(pe.view.pieces).find((q) => q.side === pe.side && q.loc.kind === 'hex')!;
      expect(at(cf2(pe.view, { type: 'fire', decl: { units: [unit.id], sw: [], target: far.id } }, pe.side, pe.engine), 'targetX')).toBeCloseTo(1, 9);
    }
    expect(checked).toBeGreaterThan(40);
  }, 240_000);
});

describe('[IMF-001] hidden piece', () => {
  it('[IMF-001] an action naming a piece that is absent from the view gives 0 for its piece-dependent features (the new ones included) and unknownPiece 1', async () => {
    const [p] = await positionsOf('sk-s7', 1);
    const ghost = 'ge.9.9.ge.999.1';
    expect(p!.view.pieces[ghost]).toBeUndefined();
    const dependent = ['nUnits', 'nSupportWeapons', 'unitObjDist', 'progress', 'firepower', 'range', 'hasPath', 'pathCostEnd', 'pathCostDelta', 'pathTurnsEnd', 'goalReachable', 'stepCos', 'fireSeverity', 'startX', 'startY', 'temDelta'];
    const f = cf2(p!.view, { type: 'move.start', units: [ghost] }, p!.side, p!.engine);
    for (const n of dependent) expect(at(f, n)).toBe(0);
    expect(at(f, 'unknownPiece')).toBe(1);
    const g = cf2(p!.view, { type: 'fire', decl: { units: [ghost], sw: [ghost + '.sw1'], target: 'zZ99' } }, p!.side, p!.engine);
    for (const n of dependent) expect(at(g, n)).toBe(0);
    expect(at(g, 'unknownPiece')).toBe(1);
    // a step of the ghost to a real hex: nothing is known about where it starts
    const hex = (Object.values(p!.view.pieces).find((q) => q.loc.kind === 'hex')!.loc as { hex: HexId }).hex;
    const h = cf2(p!.view, { type: 'rout.step', unit: ghost, to: hex }, p!.side, p!.engine);
    for (const n of dependent) expect(at(h, n)).toBe(0);
    expect(at(h, 'unknownPiece')).toBe(1);
  }, 60_000);

  it('[IMF-001] a known and an unknown piece in one action: the entries are those of the known piece alone and unknownPiece is 1; a ghost firing at a real hex has 0 piece-dependent entries', async () => {
    const ps = await positionsOf('sk-s7');
    const p = ps.find((q) => Object.values(q.view.pieces).some((z) => z.side === q.side && z.loc.kind === 'hex' && statics(q.engine.env(q.view)).counters[z.defId]?.kind === 'squad' && stepsOf(q).length > 0))!;
    expect(p).toBeDefined();
    const { map } = statics(p.engine.env(p.view));
    const known = Object.values(p.view.pieces).find((z) => z.side === p.side && z.loc.kind === 'hex' && statics(p.engine.env(p.view)).counters[z.defId]?.kind === 'squad')!;
    const from = (known.loc as { hex: HexId }).hex;
    const hex = map.neighbors(from).find((h) => !!map.hex(h))!;
    const ghost = 'ge.9.9.ge.999.1';
    const solo = cf2(p.view, { type: 'fire', decl: { units: [known.id], sw: [], target: hex } }, p.side, p.engine);
    const mixed = cf2(p.view, { type: 'fire', decl: { units: [known.id, ghost], sw: [], target: hex } }, p.side, p.engine);
    expect(at(mixed, 'unknownPiece')).toBe(1);
    expect(at(solo, 'unknownPiece')).toBe(0);
    expect(at(solo, 'hasPath')).toBe(1);
    CANDIDATE_FEATURE_NAMES_V2.forEach((n, i) => {
      if (n !== 'unknownPiece') expect(mixed[i], n).toBe(solo[i]);
    });
    // a ghost alone firing at the same real hex: everything that depends on a piece is 0, what depends on the hex stays
    const lone = cf2(p.view, { type: 'fire', decl: { units: [ghost], sw: [], target: hex } }, p.side, p.engine);
    for (const n of ['nUnits', 'nSupportWeapons', 'unitObjDist', 'progress', 'firepower', 'range', 'hasPath', 'pathCostEnd', 'pathCostDelta', 'pathTurnsEnd', 'goalReachable', 'stepCos', 'fireSeverity', 'startX', 'startY', 'temDelta']) {
      expect(at(lone, n), n).toBe(0);
    }
    expect(at(lone, 'unknownPiece')).toBe(1);
    for (const n of ['targetTem', 'targetX', 'targetY', 'targetThreat', 'friendsOnTarget', 'enemiesAdjacent']) expect(at(lone, n), n).toBe(at(solo, n));
  }, 120_000);

  it('[IMF-001] a piece the redacted view really hides (lma-4, enemy side) is unknown, a piece the view shows is not', () => {
    const { engine, owner, view, hidden } = hiddenPiecePosition();
    expect(view.pieces[hidden]).toBeUndefined();
    const f = cf2(view, { type: 'cc.declare', attacks: [{ attackers: [], targets: [hidden] }] }, owner, engine);
    expect(at(f, 'unknownPiece')).toBe(1);
    for (const v of f) expect(Number.isFinite(v)).toBe(true);
    const own = Object.values(view.pieces).find((q) => q.side === owner)!;
    const g = cf2(view, { type: 'move.start', units: [own.id] }, owner, engine);
    expect(at(g, 'unknownPiece')).toBe(0);
  });
});

describe('[IMF-001] purity', () => {
  it('[IMF-001] the same view and action twice, with other calls in between and planner calls for another view, give identical results and the (deep-frozen) view is unchanged', async () => {
    const ps = await positionsOf('sk-s7', 4);
    const [p, q] = [ps[1]!, ps[3]!];
    const before = JSON.stringify(p.view);
    deepFreeze(p.view);
    deepFreeze(q.view);
    const a = p.legal[0]!;
    const c1 = candidateFeaturesV2(p.view, a, p.side, p.engine);
    const x1 = contextFeaturesV2(p.view, p.side, p.engine);
    // planner functions called for another view and the other side
    const qenv = q.engine.env(q.view);
    const qEnemies = enemyStacks(qenv, q.side, DEFAULT_PARAMS2);
    const qThreat = buildThreatMap(qenv, q.side, DEFAULT_PARAMS2, qEnemies);
    const qGoals = goalHexesOfSide(qenv, q.side);
    const qUnits = ownStacks(qenv, q.side)[0]?.units ?? [];
    const qFrom = ownStacks(qenv, q.side)[0]?.hex;
    if (qFrom !== undefined) findPath(qenv, q.side, { units: qUnits, from: qFrom, goals: qGoals, threat: qThreat, enemies: qEnemies }, DEFAULT_PARAMS2);
    contextFeaturesV2(q.view, q.side, q.engine);
    for (const b of q.legal) candidateFeaturesV2(q.view, b, q.side, q.engine);
    candidateFeaturesV2(p.view, p.legal.at(-1)!, p.side, p.engine);
    const c2 = candidateFeaturesV2(p.view, a, p.side, p.engine);
    const x2 = contextFeaturesV2(p.view, p.side, p.engine);
    expect(c2).toEqual(c1);
    expect(x2).toEqual(x1);
    expect(JSON.stringify(p.view)).toBe(before);
    expect(Object.isFrozen(p.view)).toBe(true);
    // the result is a fresh array each time: changing it never changes the next call
    c1.numeric[0] = 12345;
    x1[0] = 12345;
    expect(candidateFeaturesV2(p.view, a, p.side, p.engine)).toEqual(c2);
    expect(contextFeaturesV2(p.view, p.side, p.engine)).toEqual(x2);
  }, 60_000);

  it('[IMF-001] the vector of an action does not depend on which actions of the decision were featurised before it (order, repeats)', async () => {
    let steps = 0;
    for (const id of ['sk-s7', 'lma-6']) {
      for (const p of await positionsOf(id, 30)) {
        const fresh = (a: Action) => candidateFeaturesV2(p.view, a, p.side, walledNone(p.engine));
        const forward = p.legal.map((a) => candidateFeaturesV2(p.view, a, p.side, p.engine));
        const backward = [...p.legal].reverse().map((a) => candidateFeaturesV2(p.view, a, p.side, p.engine)).reverse();
        expect(backward).toEqual(forward);
        // a new engine object has no memo of the view: same numbers
        p.legal.slice(0, 8).forEach((a, i) => expect(fresh(a)).toEqual(forward[i]));
        steps += stepsOf(p).length;
      }
    }
    expect(steps).toBeGreaterThan(20);
  }, 240_000);
});

/** A second engine object over the same rules (no view memo of its own): the wrapper with nothing blocked. */
function walledNone(engine: Engine): Engine {
  return walledEngine(engine, () => false);
}

describe('[IMF-001] smoke on every search scenario', () => {
  it('[IMF-001] smoke: the schema 2 context and every candidate of the first decision of each of the 14 search scenarios are finite and nothing throws', () => {
    expect(SEARCH_SCENARIOS).toHaveLength(14);
    let actions = 0;
    for (const id of SEARCH_SCENARIOS) {
      const { engine, state } = newGame(scenarioById(id)!, 'smoke', { los: 'grid' });
      const owner = engine.currentDecision(state)!.owner;
      const view = redactState(engine, state, owner);
      const ctx = contextFeaturesV2(view, owner, engine);
      expect(ctx, id).toHaveLength(CONTEXT_FEATURE_NAMES_V2.length);
      for (const v of ctx) expect(Number.isFinite(v), id).toBe(true);
      for (const a of engine.legalActions(state, owner)) {
        const f = candidateFeaturesV2(view, a, owner, engine);
        expect(f.numeric, id).toHaveLength(CANDIDATE_FEATURE_NAMES_V2.length);
        for (const v of f.numeric) expect(Number.isFinite(v), id).toBe(true);
        expect(f.typeIndex).toBeLessThan(ACTION_TYPES.length);
        actions++;
      }
    }
    expect(actions).toBeGreaterThan(14);
  }, 300_000);
});
