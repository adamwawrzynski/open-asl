import { describe, expect, it } from 'vitest';
import { scenarioById } from '@asl/content';
import { UNKNOWN_DEF_ID, isPinned, observeVictory, redactState, statics } from '@asl/rules';
import type { Engine, GameState, HexId, Piece, QueryEnv, SideId } from '@asl/engine';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import { findPath, mfPerTurn } from '../src/heuristic2/path';
import type { PathResult } from '../src/heuristic2/path';
import { buildThreatMap, enemyStacks } from '../src/heuristic2/threat';
import type { ThreatMap } from '../src/heuristic2/threat';
import { advanceUntil } from './harness';

const P = DEFAULT_PARAMS2;

/** The view of `side` at its first Movement Phase of the scenario (both sides pass until then). */
async function firstMph(id: string, side: SideId = 'am') {
  const sc = scenarioById(id)!;
  const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.phase === 'MPh' && s.attacker === side });
  return { sc, engine, state, env: viewEnv(engine, state, side) };
}

function viewEnv(engine: Engine, state: GameState, side: SideId): QueryEnv {
  return engine.env(redactState(engine, state, side));
}

/** Off-board stacks of `side` (movable units without SW), keyed by their off-board hex, sorted by hex id. */
function offboardStacks(env: QueryEnv, side: SideId, vehicles: boolean): { hex: HexId; units: string[] }[] {
  const counters = statics(env).counters;
  const by = new Map<HexId, string[]>();
  for (const pc of Object.values(env.state.pieces).sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (pc.side !== side || pc.loc.kind !== 'offboard' || !pc.loc.hex) continue;
    const k = counters[pc.defId]?.kind;
    const ok = vehicles ? k === 'vehicle' : k === 'squad' || k === 'hs' || k === 'crew' || k === 'leader';
    if (!ok) continue;
    by.set(pc.loc.hex, [...(by.get(pc.loc.hex) ?? []), pc.id]);
  }
  return [...by.entries()].map(([hex, units]) => ({ hex, units })).sort((a, b) => (a.hex < b.hex ? -1 : 1));
}

/** Goal hexes of the first victory condition of `side` that names targets. */
function goalHexes(env: QueryEnv, side: SideId): HexId[] {
  const out = new Set<HexId>();
  const walk = (o: ReturnType<typeof observeVictory>[number]) => {
    if (o.side === side) for (const t of o.targets) for (const h of t.hexes) out.add(h);
    o.children.forEach(walk);
  };
  observeVictory(env).forEach(walk);
  return [...out].sort();
}

function expectAdjacent(env: QueryEnv, r: PathResult, from: HexId) {
  const map = statics(env).map;
  const hs = r.hexes;
  expect(hs[0]).toBe(from);
  expect(hs[hs.length - 1]).toBe(r.goal);
  for (let i = 1; i < hs.length; i++) {
    const a = hs[i - 1]!;
    const b = hs[i]!;
    const adj = map.neighbors(a).includes(b) || (i === 1 && map.offboardNeighbors(a).onboard.includes(b));
    expect(adj).toBe(true);
  }
}

/** `mf` is the sum of the step costs along `hexes`; `turnsNeeded` is its turn count; `cost` adds only non-negative threat. */
function expectConsistent(env: QueryEnv, units: string[], r: PathResult, from: HexId) {
  const off = !statics(env).map.hex(from);
  let sum = 0;
  for (let i = 1; i < r.hexes.length; i++) sum += stepMf(env, units, r.hexes[i - 1]!, r.hexes[i]!, off && i === 1);
  expect(r.mf).toBeCloseTo(sum, 9);
  expect(r.turnsNeeded).toBe(Math.ceil(r.mf / mfPerTurn(env, units)));
  expect(r.cost).toBeGreaterThanOrEqual(r.mf);
}

const UNREACHABLE_SHAPE = { reachable: false, goal: null, hexes: [], mf: Infinity, cost: Infinity, turnsNeeded: Infinity };

/** MF of one step as `findPath` charges it: the dearest unit, capped at one turn's MF; `off` when it enters from off board. */
function stepMf(env: QueryEnv, units: string[], from: HexId, to: HexId, off: boolean): number {
  const perTurn = mfPerTurn(env, units);
  const worst = Math.max(...units.map((u) => (off ? env.query('move.cost', { unit: u, from: null, off: from, to, viaRoad: false }, Infinity) : env.query('move.cost', { unit: u, from, to, viaRoad: false }, Infinity))));
  return Math.min(worst, perTurn);
}

/** The first American squad stack (by piece id) on the map: its hex and units. */
function amStack(env: QueryEnv): { from: HexId; units: string[] } {
  const am = Object.values(env.state.pieces)
    .filter((p) => p.side === 'am' && p.loc.kind === 'hex' && statics(env).counters[p.defId]?.kind === 'squad')
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const from = (am[0]!.loc as { hex: HexId }).hex;
  return { from, units: am.filter((p) => (p.loc as { hex: HexId }).hex === from).map((p) => p.id) };
}

/** A view with the non-American units of `hexes` removed and (`wall`) German squads added in `wall` hexes. */
function editView(engine: Engine, env: QueryEnv, opts: { remove?: HexId[]; wall?: HexId[] }): QueryEnv {
  const tpl = Object.values(env.state.pieces).find((p) => p.side !== 'am' && p.loc.kind === 'hex' && statics(env).counters[p.defId]?.kind === 'squad')!;
  const pieces: Record<string, Piece> = Object.fromEntries(
    Object.entries(env.state.pieces).filter(([, p]) => !(p.side !== 'am' && p.loc.kind === 'hex' && (opts.remove ?? []).includes(p.loc.hex))),
  );
  (opts.wall ?? []).forEach((hex, i) => {
    pieces[`wall.${i}`] = { ...tpl, id: `wall.${i}`, loc: { kind: 'hex', hex } };
  });
  return engine.env({ ...env.state, pieces });
}

/** Candidate goal hexes of the sk-s7 map, nearest first (hex id breaks ties), at least `min` hexes from `from`. */
function farHexes(env: QueryEnv, from: HexId, min: number, max: number): HexId[] {
  const map = statics(env).map;
  return [...map.hexes()]
    .map((h) => h.id)
    .filter((h) => map.distance(from, h) >= min && map.distance(from, h) <= max)
    .sort((a, b) => map.distance(from, a) - map.distance(from, b) || (a < b ? -1 : 1));
}

const flat = (at: (h: HexId) => number): ThreatMap => ({ at, sources: () => [] });

describe('path planner: sk-s30 reinforcements', () => {
  it('sk-s30 entering stack reaches the exit', async () => {
    const { env } = await firstMph('sk-s30');
    const goals = goalHexes(env, 'am');
    expect(goals.length).toBeGreaterThan(0);
    const stacks = offboardStacks(env, 'am', false);
    expect(stacks.length).toBeGreaterThan(0);
    const st = stacks[0]!;
    const threat = buildThreatMap(env, 'am', P);
    const r = findPath(env, 'am', { units: st.units, from: st.hex, goals, threat }, P);
    expect(r.reachable).toBe(true);
    expect(goals).toContain(r.goal);
    expect(r.turnsNeeded).toBeLessThanOrEqual(5);
    expect(Number.isFinite(r.mf)).toBe(true);
    expect(mfPerTurn(env, st.units)).toBeGreaterThan(0);
    expectAdjacent(env, r, st.hex);
    expectConsistent(env, st.units, r, st.hex);
  }, 120_000);

  it('sk-s30: every entering infantry stack has a consistent path', async () => {
    const { env } = await firstMph('sk-s30');
    const goals = goalHexes(env, 'am');
    const stacks = offboardStacks(env, 'am', false);
    expect(stacks.length).toBeGreaterThan(1);
    const threat = buildThreatMap(env, 'am', P);
    for (const st of stacks) {
      const r = findPath(env, 'am', { units: st.units, from: st.hex, goals, threat }, P);
      expect(r.reachable).toBe(true);
      expect(goals).toContain(r.goal);
      expectAdjacent(env, r, st.hex);
      expectConsistent(env, st.units, r, st.hex);
    }
  }, 120_000);

  it('sk-s30 vehicle path', async () => {
    const { env } = await firstMph('sk-s30');
    const goals = goalHexes(env, 'am');
    const v = offboardStacks(env, 'am', true);
    expect(v.length).toBeGreaterThan(0);
    const unit = [v[0]!.units[0]!];
    const threat = buildThreatMap(env, 'am', P);
    const r = findPath(env, 'am', { units: unit, from: v[0]!.hex, goals, threat }, P);
    expect(r.reachable).toBe(true);
    expect(Number.isFinite(r.mf)).toBe(true);
    expect(goals).toContain(r.goal);
    expectAdjacent(env, r, v[0]!.hex);
    expectConsistent(env, unit, r, v[0]!.hex);
  }, 120_000);
});

describe('path planner: sk-s7', () => {
  it('bypasses an enemy hex', async () => {
    const { engine, env } = await firstMph('sk-s7');
    const map = statics(env).map;
    const enemies = new Set(enemyStacks(env, 'am', P).map((s) => s.hex));
    expect(enemies.size).toBeGreaterThan(0);
    const { from, units } = amStack(env);
    const flatP = { ...P, wPathExposure: 0 };
    // An enemy hex that lies on the unobstructed shortest path to a hex behind it (control: the view without that enemy).
    let found: { E: HexId; goal: HexId; control: PathResult } | null = null;
    for (const E of [...enemies].sort((a, b) => map.distance(from, a) - map.distance(from, b) || (a < b ? -1 : 1))) {
      const open = editView(engine, env, { remove: [E] });
      for (const goal of map.neighbors(E).filter((n) => !enemies.has(n) && map.distance(from, n) > map.distance(from, E)).sort()) {
        const control = findPath(open, 'am', { units, from, goals: [goal], threat: buildThreatMap(open, 'am', flatP) }, flatP);
        if (control.reachable && control.hexes.includes(E)) {
          found = { E, goal, control };
          break;
        }
      }
      if (found) break;
    }
    expect(found).not.toBeNull();
    const { E, goal, control } = found!;
    // With the enemy in place the planner detours: the default weights and the no-exposure weights both avoid E.
    for (const params of [P, flatP]) {
      const r = findPath(env, 'am', { units, from, goals: [goal], threat: buildThreatMap(env, 'am', params) }, params);
      expect(r.reachable).toBe(true);
      expect(r.goal).toBe(goal);
      expect(r.hexes).not.toContain(E);
    }
    const detour = findPath(env, 'am', { units, from, goals: [goal], threat: buildThreatMap(env, 'am', flatP) }, flatP);
    expect(detour.mf).toBeGreaterThanOrEqual(control.mf);
    expect(detour.hexes).not.toEqual(control.hexes);
    // Shared enemy stacks (`q.enemies`): the same stacks give the same path; without E's stack E is no longer blocked.
    const all = enemyStacks(env, 'am', flatP);
    const flatThreat = buildThreatMap(env, 'am', flatP, all);
    expect(findPath(env, 'am', { units, from, goals: [goal], threat: flatThreat, enemies: all }, flatP)).toEqual(detour);
    const without = findPath(env, 'am', { units, from, goals: [goal], threat: flatThreat, enemies: all.filter((s) => s.hex !== E) }, flatP);
    expect(without.reachable).toBe(true);
    expect(without.hexes).toContain(E);
    // An enemy hex is enterable when it is the goal.
    const into = findPath(env, 'am', { units, from, goals: [E], threat: buildThreatMap(env, 'am', flatP) }, flatP);
    expect(into.reachable).toBe(true);
    expect(into.goal).toBe(E);
  }, 120_000);

  it('unreachable: a goal walled off by enemy hexes, no goals, no units, an immobile stack', async () => {
    const { engine, env } = await firstMph('sk-s7');
    const map = statics(env).map;
    const { from, units } = amStack(env);
    const goals = farHexes(env, from, 4, 8).filter((h) => map.neighbors(h).length === 6);
    const open = (e: QueryEnv, g: HexId) => findPath(e, 'am', { units, from, goals: [g], threat: buildThreatMap(e, 'am', P) }, P);
    const G = goals.find((g) => open(env, g).reachable)!;
    expect(G).toBeDefined();
    const walled = editView(engine, env, { wall: map.neighbors(G) });
    expect(open(walled, G)).toEqual(UNREACHABLE_SHAPE);
    expect(open(walled, G).goal).toBeNull();
    const threat = buildThreatMap(env, 'am', P);
    expect(findPath(env, 'am', { units, from, goals: [], threat }, P)).toEqual(UNREACHABLE_SHAPE);
    expect(findPath(env, 'am', { units: [], from, goals: [G], threat }, P)).toEqual(UNREACHABLE_SHAPE);
    // A stack that cannot move at all: unreachable unless it is already on the goal.
    const stuck = Object.create(env) as QueryEnv;
    stuck.query = ((name: string, ctx: unknown, def: unknown) => (name === 'unit.mf' ? 0 : env.query(name as never, ctx as never, def as never))) as QueryEnv['query'];
    expect(mfPerTurn(stuck, units)).toBe(0);
    expect(findPath(stuck, 'am', { units, from, goals: [G], threat }, P)).toEqual(UNREACHABLE_SHAPE);
    const here = findPath(stuck, 'am', { units, from, goals: [from], threat }, P);
    expect(here).toMatchObject({ reachable: true, goal: from, hexes: [from], mf: 0, cost: 0, turnsNeeded: 0 });
  }, 120_000);

  it('wPathExposure steers the path around a high-threat hex and 0 takes the shortest', async () => {
    const { env } = await firstMph('sk-s7');
    const { from, units } = amStack(env);
    const none = flat(() => 0);
    const wP = { ...P, wPathExposure: 1 };
    const zeroP = { ...P, wPathExposure: 0 };
    let checked = 0;
    for (const goal of farHexes(env, from, 4, 6)) {
      const short = findPath(env, 'am', { units, from, goals: [goal], threat: none }, wP);
      if (!short.reachable || short.hexes.length < 3) continue;
      const hot = new Set(short.hexes.slice(1, -1));
      const hotMap = flat((h) => (hot.has(h) ? 100 : 0));
      const avoid = findPath(env, 'am', { units, from, goals: [goal], threat: hotMap }, wP);
      if (!avoid.reachable) continue;
      const expo = (r: PathResult) => r.hexes.reduce((n, h) => n + hotMap.at(h), 0);
      // The shortest path itself is what 0 weight takes, hot hexes or not (ties follow the fixed expansion order).
      const ignore = findPath(env, 'am', { units, from, goals: [goal], threat: hotMap }, zeroP);
      expect(ignore.hexes).toEqual(short.hexes);
      expect(ignore.mf).toBe(short.mf);
      expect(ignore.cost).toBe(ignore.mf);
      if (expo(avoid) >= expo(ignore)) continue;
      expect(avoid.mf).toBeGreaterThanOrEqual(short.mf);
      expect(avoid.hexes).not.toEqual(short.hexes);
      expect(avoid.cost).toBeLessThan(expo(ignore) + ignore.mf);
      checked++;
      if (checked >= 3) break;
    }
    expect(checked).toBeGreaterThan(0);
  }, 120_000);

  it('deterministic', async () => {
    const { env } = await firstMph('sk-s7');
    const map = statics(env).map;
    const am = Object.values(env.state.pieces).filter((p) => p.side === 'am' && p.loc.kind === 'hex' && statics(env).counters[p.defId]?.kind === 'squad').sort((a, b) => (a.id < b.id ? -1 : 1));
    const from = (am[0]!.loc as { hex: HexId }).hex;
    const goals = goalHexes(env, 'am').slice(0, 20);
    const run = () => findPath(env, 'am', { units: [am[0]!.id], from, goals, threat: buildThreatMap(env, 'am', P) }, P);
    expect(run()).toEqual(run());
    const ids = [...map.hexes()].map((h) => h.id).sort().slice(0, 50);
    const t1 = buildThreatMap(env, 'am', P);
    const t2 = buildThreatMap(env, 'am', P);
    expect(ids.map((h) => t1.at(h))).toEqual(ids.map((h) => t2.at(h)));
    expect(enemyStacks(env, 'am', P)).toEqual(enemyStacks(env, 'am', P));
  }, 120_000);

  it('threat follows LOS', async () => {
    const { engine, env } = await firstMph('sk-s7');
    const map = statics(env).map;
    const stacks = enemyStacks(env, 'am', P);
    expect(stacks.length).toBeGreaterThan(0);
    const threat = buildThreatMap(env, 'am', P);
    const hexes = [...map.hexes()].map((h) => h.id).sort();
    // A hex in the stack's range with a clear LOS draws fire; a hex nobody sees draws none.
    const seen = hexes.filter((h) => threat.sources(h).length > 0);
    const unseen = hexes.filter((h) => threat.sources(h).length === 0);
    expect(seen.length).toBeGreaterThan(0);
    expect(unseen.length).toBeGreaterThan(0);
    // Nobody within twice its range, or no clear LOS: no source, no threat; every source is in 2x range with a clear LOS.
    const beyond = hexes.filter((h) => stacks.every((st) => map.distance(st.hex, h) > 2 * st.range));
    expect(beyond.length).toBeGreaterThan(0);
    for (const h of beyond) {
      expect(threat.sources(h)).toEqual([]);
      expect(threat.at(h)).toBe(0);
    }
    for (const h of seen) {
      for (const src of threat.sources(h)) {
        const st = stacks.find((x) => x.hex === src)!;
        expect(map.distance(src, h)).toBeLessThanOrEqual(2 * st.range);
        expect(src === h || env.query('los.trace', { from: src, to: h }, { clear: true, hindrance: 0, parts: [] }).clear).toBe(true);
      }
    }
    for (const h of unseen) expect(threat.at(h)).toBe(0);
    const inRange = hexes.filter((h) =>
      stacks.some((s) => map.distance(s.hex, h) <= s.range && s.hex !== h && env.query('los.trace', { from: s.hex, to: h }, { clear: true, hindrance: 0, parts: [] }).clear),
    );
    expect(inRange.length).toBeGreaterThan(0);
    for (const h of inRange) expect(threat.at(h)).toBeGreaterThan(0);

    // Pin every unit of a stack: a hex it alone fires at draws 0.2 times as much.
    const target = hexes.find((h) => {
      const src = threat.sources(h);
      return src.length === 1 && threat.at(h) > 0 && stacks.find((s) => s.hex === src[0])!.suppressed === false;
    });
    expect(target).toBeDefined();
    const only = stacks.find((s) => s.hex === threat.sources(target!)[0])!;
    const pinned: GameState = {
      ...env.state,
      pieces: Object.fromEntries(
        Object.entries(env.state.pieces).map(([id, p]): [string, Piece] => [id, only.units.includes(id) ? { ...p, tags: { ...p.tags, pinned: true } } : p]),
      ),
    };
    expect(only.units.every((u) => isPinned(pinned.pieces[u]!))).toBe(true);
    const env2 = engine.env(pinned);
    const t2 = buildThreatMap(env2, 'am', P);
    expect(enemyStacks(env2, 'am', P).find((s) => s.hex === only.hex)!.suppressed).toBe(true);
    expect(t2.at(target!)).toBeCloseTo(threat.at(target!) * P.pSuppressedThreatFactor, 6);
    expect(P.pSuppressedThreatFactor).toBeCloseTo(0.2, 6);
  }, 120_000);
});

describe('path planner: hidden defenders', () => {
  it('no visible enemy: zero threat and a path to a controlHexes goal', async () => {
    // lma-2 hides only its HIP defender; its other German units stand in the open at turn 1. The view of "no visible
    // enemy" is therefore the real am view with the enemy units removed (the HIP unit is not in it either way).
    const { engine, env: full } = await firstMph('lma-2');
    expect(Object.values(full.state.pieces).some((p) => p.side !== 'am' && p.loc.kind === 'hex' && p.tags['hip'] === true)).toBe(false);
    const view: GameState = {
      ...full.state,
      pieces: Object.fromEntries(Object.entries(full.state.pieces).filter(([, p]) => !(p.side !== 'am' && p.loc.kind === 'hex'))),
    };
    const env = engine.env(view);
    const map = statics(env).map;
    expect(enemyStacks(env, 'am', P)).toEqual([]);
    const threat = buildThreatMap(env, 'am', P);
    for (const h of map.hexes()) {
      expect(threat.at(h.id)).toBe(0);
      expect(threat.sources(h.id)).toEqual([]);
    }
    const goals = goalHexes(env, 'am');
    expect(goals.length).toBeGreaterThan(0);
    const st = offboardStacks(env, 'am', false)[0]!;
    const r = findPath(env, 'am', { units: st.units, from: st.hex, goals, threat }, P);
    expect(r.reachable).toBe(true);
    expect(goals).toContain(r.goal);
  }, 120_000);

  it('a "?" stand-in counts pStandInFp at range 6 and is never suppressed', async () => {
    const { env } = await firstMph('demo-pacific');
    const stacks = enemyStacks(env, 'am', P).filter((s) => s.standIn);
    expect(stacks.length).toBeGreaterThan(0);
    for (const s of stacks) {
      expect(s.fp).toBeGreaterThanOrEqual(P.pStandInFp);
      expect(s.range).toBeGreaterThanOrEqual(6);
      expect(s.suppressed).toBe(false);
    }
    const threat = buildThreatMap(env, 'am', P);
    const s = stacks[0]!;
    const near = statics(env).map.neighbors(s.hex).filter((n) => threat.sources(n).includes(s.hex));
    expect(near.length).toBeGreaterThan(0);
    for (const n of near) expect(threat.at(n)).toBeGreaterThan(0);
  }, 120_000);
});
