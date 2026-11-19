import { describe, expect, it } from 'vitest';
import { scenarioById } from '@asl/content';
import { UNKNOWN_DEF_ID, isPinned, observeVictory, redactState, statics } from '@asl/rules';
import type { Engine, GameState, HexId, Piece, QueryEnv, SideId } from '@asl/engine';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import { findPath, mfPerTurn } from '../src/heuristic2/path';
import type { PathResult } from '../src/heuristic2/path';
import { buildThreatMap, enemyStacks } from '../src/heuristic2/threat';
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
  }, 120_000);
});

describe('path planner: sk-s7', () => {
  it('bypasses an enemy hex', async () => {
    const { env } = await firstMph('sk-s7');
    const map = statics(env).map;
    const enemies = new Set(enemyStacks(env, 'am', P).map((s) => s.hex));
    expect(enemies.size).toBeGreaterThan(0);
    const am = Object.values(env.state.pieces)
      .filter((p) => p.side === 'am' && p.loc.kind === 'hex' && statics(env).counters[p.defId]?.kind === 'squad')
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    const first = am[0]!;
    const from = (first.loc as { hex: HexId }).hex;
    const units = am.filter((p) => (p.loc as { hex: HexId }).hex === from).map((p) => p.id);
    const E = [...enemies].sort((a, b) => map.distance(from, a) - map.distance(from, b) || (a < b ? -1 : 1))[0]!;
    const goal = map
      .neighbors(E)
      .filter((n) => !enemies.has(n) && map.distance(from, n) > map.distance(from, E))
      .sort()[0];
    expect(goal).toBeDefined();
    const threat = buildThreatMap(env, 'am', P);
    const r = findPath(env, 'am', { units, from, goals: [goal!], threat }, P);
    expect(r.reachable).toBe(true);
    expect(r.hexes).not.toContain(E);
    expect(r.goal).toBe(goal);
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
    for (const n of near) expect(threat.at(n)).toBeGreaterThan(0);
  }, 120_000);
});
