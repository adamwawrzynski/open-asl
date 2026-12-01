import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import type { Action, GameState } from '@asl/engine';
import { buildReplay, extendReplay } from '../src/match/replayTimeline';

const sc = scenarioById('sk-s7')!;

/** Play legal actions (a fixed pick pattern) under one LOS mode; returns what was played and where it ended. */
function record(los: 'grid' | 'pixel' | undefined, seed: string, max: number): { actions: Action[]; final: GameState } {
  const { engine, state: s0 } = newGame(sc, seed, los ? { los } : {});
  let state = s0;
  const actions: Action[] = [];
  let n = 0;
  while (actions.length < max && !state.result) {
    const owner = engine.currentDecision(state)!.owner;
    const legal = engine.legalActions(state, owner);
    const a = legal[(n++ * 5) % legal.length]!;
    actions.push(a);
    state = engine.submit(state, a).state;
  }
  return { actions, final: state };
}

describe('a replay under the recorded LOS mode', () => {
  it('rebuilds a game recorded with grid LOS when told the mode, with no error', () => {
    const { actions, final } = record('grid', 'los-grid', 300);
    expect(actions.length).toBeGreaterThan(100);
    const replay = buildReplay(sc, 'los-grid', actions, { los: 'grid' });
    expect(replay.error).toBeNull();
    expect(replay.frames).toHaveLength(actions.length + 1);
    expect(replay.frames[actions.length]!.state).toEqual(final);
  });

  it('carries a grid replay on with extendReplay without naming the mode again', () => {
    const { actions, final } = record('grid', 'los-grid', 300);
    const part = buildReplay(sc, 'los-grid', actions.slice(0, 50), { los: 'grid' });
    const full = extendReplay(part, actions);
    expect(full.error).toBeNull();
    expect(full.frames[actions.length]!.state).toEqual(final);
  });

  it('keeps the default (pixel) path unchanged for callers that name no mode', () => {
    const { actions, final } = record(undefined, 'los-default', 150);
    for (const replay of [buildReplay(sc, 'los-default', actions), buildReplay(sc, 'los-default', actions, {}), buildReplay(sc, 'los-default', actions, { los: 'pixel' })]) {
      expect(replay.error).toBeNull();
      expect(replay.frames).toHaveLength(actions.length + 1);
      expect(replay.frames[actions.length]!.state).toEqual(final);
    }
  }, 30_000);
});
