import { describe, expect, it } from 'vitest';
import { cubeToPixel } from '@asl/engine';
import type { Action, Engine, GameState, HexId, QueryEnv, SideId } from '@asl/engine';
import { iftColumn, moveState, statics } from '@asl/rules';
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
