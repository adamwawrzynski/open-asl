import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { redactState, statics } from '@asl/rules';
import { DEFAULT_PARAMS, mergeParams } from '../src/heuristic/params';
import { objectiveDistance, objectivesFor } from '../src/heuristic/objectives';

function envFor(id: string) {
  const sc = scenarioById(id)!;
  const { engine, state } = newGame(sc, 's', { los: 'grid' });
  return { sc, env: engine.env(state) };
}

describe('mergeParams', () => {
  it('returns the defaults and applies overrides', () => {
    expect(mergeParams()).toEqual(DEFAULT_PARAMS);
    expect(mergeParams({ wFire: 2 }).wFire).toBe(2);
    expect(mergeParams({ wFire: 2 }).wCover).toBe(DEFAULT_PARAMS.wCover);
    expect(DEFAULT_PARAMS).toEqual({
      wObjective: 1,
      wFire: 0.6,
      wCover: 0.3,
      wExposure: 0.4,
      wCohesion: 0.2,
      endBelow: 0,
      maxActionsPerPhase: 150,
    });
  });

  it('ignores an undefined or non-finite override instead of writing NaN over the default', () => {
    const merged = mergeParams({ wFire: undefined, wCover: Number.NaN, wExposure: Infinity, endBelow: -Infinity, wCohesion: 0.5 });
    expect(merged).toEqual({ ...DEFAULT_PARAMS, wCohesion: 0.5 });
    expect(Object.values(merged).every(Number.isFinite)).toBe(true);
    expect(mergeParams({ wFire: undefined })).toEqual(DEFAULT_PARAMS);
    // A legitimate zero or negative number is kept.
    expect(mergeParams({ wFire: 0, endBelow: -1 })).toMatchObject({ wFire: 0, endBelow: -1 });
  });
});

describe('objectivesFor', () => {
  it('gives both sides objectives in sk-s7', () => {
    const { sc, env } = envFor('sk-s7');
    for (const s of sc.sides) expect(objectivesFor(env, s.side).length).toBeGreaterThan(0);
  });

  it('falls back to the opponent conditions for a side with none of its own', () => {
    const { env } = envFor('sk-s7');
    const ge = objectivesFor(env, 'ge');
    expect(ge.length).toBeGreaterThan(0);
    expect(ge.every((o) => o.hexes.length > 0)).toBe(true);
  });

  it('puts exit objectives on the map edge in sk-s8', () => {
    const { sc, env } = envFor('sk-s8');
    const map = statics(env).map;
    const exiting = sc.sides.map((s) => s.side).filter((s) => objectivesFor(env, s).length > 0);
    expect(exiting.length).toBe(sc.sides.length);
    const edges = new Set<string>();
    for (const e of ['N', 'S', 'E', 'W']) {
      for (const h of map.edge(e)) edges.add(h);
    }
    for (const side of exiting) {
      for (const o of objectivesFor(env, side)) {
        for (const h of o.hexes) expect(edges.has(h)).toBe(true);
      }
    }
  });
});

describe('objectiveDistance', () => {
  it('is 0 on an objective hex, at least 1 elsewhere and monotone toward the goal', () => {
    const { sc, env } = envFor('sk-s7');
    const map = statics(env).map;
    const side = sc.sides[0]!.side;
    const goal = objectivesFor(env, side).flatMap((o) => o.hexes);
    const target = goal[0]!;
    expect(objectiveDistance(env, side, target)).toBe(0);
    const other = [...map.hexes()].map((h) => h.id).find((h) => !goal.includes(h))!;
    expect(objectiveDistance(env, side, other)).toBeGreaterThanOrEqual(1);
    // Stepping to the neighbour nearest the goal never increases the distance.
    for (const h of [...map.hexes()].map((x) => x.id).slice(0, 200)) {
      const d = objectiveDistance(env, side, h);
      if (d === 0) continue;
      const best = Math.min(...map.neighbors(h).map((n) => objectiveDistance(env, side, n)));
      expect(best).toBeLessThan(d);
    }
  });
});

/** sk-s7 at the first American Movement Phase (setup by first legal actions, every phase ended), seen by 'am'. */
function s7AmericanMph() {
  const sc = scenarioById('sk-s7')!;
  const { engine, state: s0 } = newGame(sc, 's', { los: 'grid' });
  let state = s0;
  for (let i = 0; i < 200 && !(state.phase === 'MPh' && state.attacker === 'am'); i++) {
    const side = engine.currentDecision(state)!.owner;
    const legal = engine.legalActions(state, side);
    state = engine.submit(state, legal.find((a) => a.type === 'endPhase') ?? legal[0]!).state;
  }
  expect(state.phase).toBe('MPh');
  return { engine, env: engine.env(redactState(engine, state, 'am')) };
}

describe('area objectives (noGoodOrderEnemyIn, clearAreas) and the no-objective fallback', () => {
  it('sk-s7: the American stacks get a real gradient at their first Movement Phase (the stone-building area does not mean "stand anywhere in it")', () => {
    const { env } = s7AmericanMph();
    const hexes = [...new Set(Object.values(env.state.pieces).filter((p) => p.side === 'am' && p.loc.kind === 'hex').map((p) => (p.loc as { hex: string }).hex))];
    expect(hexes.length).toBeGreaterThan(1);
    const d = hexes.map((h) => objectiveDistance(env, 'am', h));
    for (const x of d) expect(x).toBeGreaterThan(0);
    expect(new Set(d).size).toBeGreaterThan(1);
  });

  it('sk-s7: the area objective targets the hexes of visible enemy units in it, held when none is visible', () => {
    const { engine, env } = s7AmericanMph();
    const geHexes = new Set(Object.values(env.state.pieces).filter((p) => p.side === 'ge' && p.loc.kind === 'hex').map((p) => (p.loc as { hex: string }).hex));
    const objs = objectivesFor(env, 'am');
    // Some unheld objective consists only of hexes holding German pieces (the pull toward enemies in the area).
    expect(objs.some((o) => !o.held && o.hexes.length > 0 && o.hexes.every((h) => geHexes.has(h)))).toBe(true);
    // Without any German piece on the map, the area counts as held.
    const empty = { ...env.state, pieces: Object.fromEntries(Object.entries(env.state.pieces).filter(([, p]) => p.side !== 'ge')) };
    const envEmpty = engine.env(empty);
    const area = objectivesFor(envEmpty, 'am').filter((o) => o.hexes.length > 20);
    expect(area.length).toBeGreaterThan(0);
    expect(area.every((o) => o.held)).toBe(true);
  });

  it('demo-armor: a side whose conditions name no hexes (afvLead) is pulled toward visible enemy units', () => {
    const sc = scenarioById('demo-armor')!;
    const { engine, state } = newGame(sc, 's', { los: 'grid' });
    const env = engine.env(redactState(engine, state, 'am'));
    const objs = objectivesFor(env, 'am');
    expect(objs.length).toBeGreaterThan(0);
    expect(objs.every((o) => !o.held)).toBe(true);
    // The American infantry at yL5 has somewhere to go.
    expect(objectiveDistance(env, 'am', 'yL5')).toBeGreaterThan(0);
    const d = objectiveDistance(env, 'am', 'yL5');
    const next = Math.min(...statics(env).map.neighbors('yL5').map((n) => objectiveDistance(env, 'am', n)));
    expect(next).toBeLessThan(d);
  });
});
