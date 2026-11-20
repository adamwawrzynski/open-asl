import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { redactState } from '@asl/rules';
import type { Engine, GameState, SideId } from '@asl/engine';
import { rngFor } from '../src';
import { evaluate, progressOf } from '../src/search/eval';
import { buildGoalTree } from '../src/heuristic2/vc';
import type { GoalTree } from '../src/heuristic2/vc';

/** Plays `n` decisions (or to the end) with the seeded random driver. */
function play(id: string, n: number, seed = 'evl'): { engine: Engine; state: GameState; sides: SideId[] } {
  const sc = scenarioById(id)!;
  const { engine, state: s0 } = newGame(sc, seed, { los: 'grid' });
  const rand = rngFor(seed, 'driver', 'random');
  let state = s0;
  for (let i = 0; i < n && !state.result; i++) {
    const dec = engine.currentDecision(state);
    if (!dec) break;
    const legal = engine.legalActions(state, dec.owner);
    if (legal.length === 0) break;
    state = engine.submit(state, legal[Math.floor(rand() * legal.length)]!).state;
  }
  return { engine, state, sides: sc.sides.map((s) => s.side) };
}

describe('[EVL-001] evaluation function', () => {
  for (const id of ['sk-s7', 'sk-s31', 'lma-6']) {
    it(`antisymmetric on non-terminal views of ${id}`, () => {
      for (const n of [0, 25, 60]) {
        const { engine, state, sides } = play(id, n);
        expect(state.result).toBeNull();
        const [a, b] = sides as [SideId, SideId];
        const va = evaluate(redactState(engine, state, a), a, engine);
        const vb = evaluate(redactState(engine, state, b), b, engine);
        // The same view for both sides, so antisymmetry is exact.
        const view = redactState(engine, state, a);
        expect(evaluate(view, a, engine) + evaluate(view, b, engine)).toBe(0);
        expect(Math.abs(va)).toBeLessThanOrEqual(1);
        expect(Math.abs(vb)).toBeLessThanOrEqual(1);
      }
    });
  }

  it('is not degenerate: some non-terminal view has a non-zero value', () => {
    const values: number[] = [];
    for (const id of ['sk-s7', 'sk-s31', 'lma-6']) {
      for (const n of [0, 25, 60]) {
        const { engine, state, sides } = play(id, n);
        values.push(evaluate(redactState(engine, state, sides[0]!), sides[0]!, engine));
      }
    }
    expect(values.some((v) => v !== 0)).toBe(true);
  });

  it('a finished game is +1 for the winner, -1 for the loser, 0 for a draw (from the engine outcome)', () => {
    const { engine, state, sides } = play('sk-s7', 0);
    const [a, b] = sides as [SideId, SideId];
    const done = (winner: SideId | null): GameState => ({ ...state, result: { winner, reason: 'test' } });
    expect(evaluate(done(a), a, engine)).toBe(1);
    expect(evaluate(done(a), b, engine)).toBe(-1);
    expect(evaluate(done(b), a, engine)).toBe(-1);
    expect(evaluate(done(b), b, engine)).toBe(1);
    expect(evaluate(done(null), a, engine)).toBe(0);
    expect(evaluate(done(null), b, engine)).toBe(0);
  });

  it('a really finished game (played to its end) is terminal for both sides', () => {
    const sc = scenarioById('sk-s7')!;
    const { engine, state: s0 } = newGame(sc, 'evl-end', { los: 'grid' });
    let state = s0;
    for (let i = 0; i < 6000 && !state.result; i++) {
      const dec = engine.currentDecision(state)!;
      const legal = engine.legalActions(state, dec.owner);
      // First end-type legal action, else the first legal action: the cheapest way to run the clock out.
      const pick = legal.find((a) => a.type === 'endPhase' || a.type === 'defPass') ?? legal[0]!;
      state = engine.submit(state, pick).state;
    }
    expect(state.result).not.toBeNull();
    const [a, b] = sc.sides.map((s) => s.side) as [SideId, SideId];
    const w = state.result!.winner;
    const va = evaluate(redactState(engine, state, a), a, engine);
    const vb = evaluate(redactState(engine, state, b), b, engine);
    expect([va, vb]).toEqual(w === a ? [1, -1] : w === b ? [-1, 1] : [0, 0]);
  });

  it('a side without a goal tree contributes progress 0', () => {
    const tree = (roots: { progress: number }[]): GoalTree => ({ side: 'x', offensive: roots.length > 0, roots: roots as never, vetoes: [] });
    expect(progressOf(tree([]))).toBe(0);
    expect(progressOf(tree([{ progress: 0.25 }, { progress: 0.75 }]))).toBe(0.75);
  });

  it('on a real position the side without roots is valued minus the other side progress, with no error', () => {
    const withProgress: number[] = [];
    for (const n of [0, 25, 60, 100]) {
      const { engine, state, sides } = play('sk-s7', n);
      const [a, b] = sides as [SideId, SideId];
      const view = redactState(engine, state, a);
      const env = engine.env(view);
      const trees = { [a]: buildGoalTree(env, a), [b]: buildGoalTree(env, b) };
      const bare = sides.filter((x) => trees[x]!.roots.length === 0);
      expect(bare).toHaveLength(1); // exactly one side of sk-s7 has no goal tree
      const bareSide = bare[0]!;
      const other = bareSide === a ? b : a;
      const otherProgress = progressOf(trees[other]!);
      expect(progressOf(trees[bareSide]!)).toBe(0);
      expect(evaluate(view, bareSide, engine)).toBe(-otherProgress);
      expect(evaluate(view, other, engine)).toBe(otherProgress);
      withProgress.push(otherProgress);
    }
    expect(withProgress.some((x) => x > 0)).toBe(true);
  });
});

describe('[EVL-002] evaluation purity', () => {
  it('same input twice, with other evaluations in between, is bit-identical and leaves the view unchanged', () => {
    const { engine, state, sides } = play('sk-s7', 40);
    const [a, b] = sides as [SideId, SideId];
    const view = redactState(engine, state, a);
    const before = structuredClone(view);
    const first = evaluate(view, a, engine);
    evaluate(view, b, engine);
    const other = play('lma-6', 30);
    evaluate(redactState(other.engine, other.state, other.sides[1]!), other.sides[1]!, other.engine);
    const second = evaluate(view, a, engine);
    expect(Object.is(first, second)).toBe(true);
    expect(view).toEqual(before);
  });

  it('does not mutate a frozen engine state either (and returns the same value as on its redacted view)', () => {
    const { engine, state, sides } = play('sk-s7', 40);
    // `engine.submit` output is immer-frozen; a write by `evaluate` would throw in strict mode or leave a diff.
    expect(Object.isFrozen(state)).toBe(true);
    const before = structuredClone(state);
    const v = evaluate(state, sides[0]!, engine);
    expect(Object.isFrozen(state)).toBe(true);
    expect(state).toEqual(before);
    expect(Object.is(v, evaluate(redactState(engine, state, sides[0]!), sides[0]!, engine))).toBe(true);
  });
});
