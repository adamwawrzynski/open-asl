import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { statics } from '@asl/rules';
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
