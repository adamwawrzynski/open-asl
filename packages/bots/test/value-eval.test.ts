import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { redactState, statics } from '@asl/rules';
import type { Engine, GameState, SideId } from '@asl/engine';
import { rngFor } from '../src';
import { attackerOf } from './harness';
import { SEARCH_SCENARIOS } from '../src/search/scenarios';
import { evaluateLearned, loadValueModel, scenarioAttacker, predictAttackerWin, VALUE_FEATURE_NAMES, valueFeatures } from '../src/search/value';
import type { ValueModel } from '../src/search/value';
import { modelJson } from './valueModelFixture';

/** Plays `n` decisions (or to the end) with the seeded random driver. */
function play(id: string, n: number, seed = 'val'): { engine: Engine; state: GameState; sides: SideId[] } {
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

const N = VALUE_FEATURE_NAMES.length;
/** A model with non-trivial, deterministic weights, means and scales. */
const busy = (): ValueModel =>
  loadValueModel(
    modelJson({
      bias: -0.3,
      weights: VALUE_FEATURE_NAMES.map((_, i) => ((i * 7) % 11) / 5 - 1),
      mean: VALUE_FEATURE_NAMES.map((_, i) => (i % 4) / 10),
      scale: VALUE_FEATURE_NAMES.map((_, i) => 0.5 + (i % 3)),
    }),
  );
/** A model whose logit is `bias` whatever the features. */
const constant = (bias: number): ValueModel => loadValueModel(modelJson({ bias }));

describe('[VAL-002] learned evaluation', () => {
  it('[VAL-002] antisymmetry: a non-terminal view evaluated for both sides gives exactly opposite values, in [-1, 1]', () => {
    const model = busy();
    let nonZero = 0;
    for (const id of SEARCH_SCENARIOS) {
      for (const n of [0, 30]) {
        const { engine, state, sides } = play(id, n);
        if (state.result) continue;
        const [a, b] = sides as [SideId, SideId];
        const view = redactState(engine, state, a);
        const va = evaluateLearned(view, a, engine, model);
        const vb = evaluateLearned(view, b, engine, model);
        expect(Object.is(va, -vb)).toBe(true);
        expect(Number.isFinite(va)).toBe(true);
        expect(Math.abs(va)).toBeLessThanOrEqual(1);
        if (va !== 0) nonZero++;
      }
    }
    expect(nonZero).toBeGreaterThan(0);
  });

  it('[VAL-002] the value is 2p - 1 for the attacker and 1 - 2p for the defender, p from predictAttackerWin on valueFeatures', () => {
    const model = busy();
    const { engine, state, sides } = play('sk-s31', 40);
    const att = attackerOf(scenarioById('sk-s31')!);
    const def = sides.find((s) => s !== att)!;
    const p = predictAttackerWin(valueFeatures(state, att, engine), model);
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThan(1);
    expect(evaluateLearned(state, att, engine, model)).toBe(2 * p - 1);
    expect(evaluateLearned(state, def, engine, model)).toBe(-(2 * p - 1));
  });

  it('[VAL-002] terminal states: +1 for the winner, -1 for the loser, 0 for a draw, whatever the model', () => {
    const { engine, state, sides } = play('sk-s7', 0);
    const [a, b] = sides as [SideId, SideId];
    const done = (winner: SideId | null): GameState => ({ ...state, result: { winner, reason: 'test' } });
    for (const model of [busy(), constant(50), constant(-50), constant(0)]) {
      expect(evaluateLearned(done(a), a, engine, model)).toBe(1);
      expect(evaluateLearned(done(a), b, engine, model)).toBe(-1);
      expect(evaluateLearned(done(b), a, engine, model)).toBe(-1);
      expect(evaluateLearned(done(b), b, engine, model)).toBe(1);
      expect(evaluateLearned(done(null), a, engine, model)).toBe(0);
      expect(evaluateLearned(done(null), b, engine, model)).toBe(0);
    }
  });

  it('[VAL-002] probability to value: a model giving 0.75 values the attacker 0.5 and the defender -0.5', () => {
    const model = constant(Math.log(3));
    const { engine, state, sides } = play('sk-s7', 40);
    const att = attackerOf(scenarioById('sk-s7')!);
    const def = sides.find((s) => s !== att)!;
    expect(predictAttackerWin(valueFeatures(state, att, engine), model)).toBeCloseTo(0.75, 12);
    expect(evaluateLearned(state, att, engine, model)).toBeCloseTo(0.5, 12);
    expect(evaluateLearned(state, def, engine, model)).toBeCloseTo(-0.5, 12);
  });

  it('[VAL-002] the value is finite and in [-1, 1] for extreme logits (no NaN, no Infinity)', () => {
    const { engine, state, sides } = play('sk-s7', 40);
    for (const bias of [1e3, -1e3, 1e6, -1e6, 1e300, -1e300]) {
      for (const side of sides) {
        const v = evaluateLearned(state, side, engine, constant(bias));
        expect(Number.isFinite(v)).toBe(true);
        expect(Math.abs(v)).toBeLessThanOrEqual(1);
      }
      const p = predictAttackerWin(valueFeatures(state, sides[0]!, engine), constant(bias));
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThanOrEqual(1);
    }
    expect(evaluateLearned(state, attackerOf(scenarioById('sk-s7')!), engine, constant(1e6))).toBe(1);
    expect(evaluateLearned(state, attackerOf(scenarioById('sk-s7')!), engine, constant(-1e6))).toBe(-1);
  });

  it('[VAL-002] predictAttackerWin is sigmoid(bias + sum w (x - mean) / scale)', () => {
    const w = new Array<number>(N).fill(0);
    const mean = new Array<number>(N).fill(0);
    const scale = new Array<number>(N).fill(1);
    w[0] = 2;
    mean[0] = 0.5;
    scale[0] = 0.25;
    w[3] = -1;
    const model = loadValueModel(modelJson({ bias: 0.1, weights: w, mean, scale }));
    const x = new Array<number>(N).fill(0);
    x[0] = 0.75;
    x[3] = 0.4;
    const z = 0.1 + (2 * (0.75 - 0.5)) / 0.25 + -1 * (0.4 - 0) / 1;
    expect(predictAttackerWin(x, model)).toBeCloseTo(1 / (1 + Math.exp(-z)), 12);
    // Large negative and positive logits saturate without NaN.
    expect(predictAttackerWin(x, constant(-800))).toBe(0);
    expect(predictAttackerWin(x, constant(800))).toBe(1);
  });

  it('[VAL-002] predictAttackerWin rejects a feature vector of the wrong length', () => {
    expect(() => predictAttackerWin([0, 1], constant(0))).toThrow(/feature/);
    expect(() => predictAttackerWin(new Array<number>(N + 1).fill(0), constant(0))).toThrow(/feature/);
  });

  it('[VAL-002] same input, same value: bit-identical with other evaluations in between, view and model unchanged', () => {
    const model = busy();
    const { engine, state, sides } = play('sk-s7', 40);
    const [a, b] = sides as [SideId, SideId];
    const view = redactState(engine, state, a);
    const viewBefore = structuredClone(view);
    const modelBefore = structuredClone(model);
    const first = evaluateLearned(view, a, engine, model);
    evaluateLearned(view, b, engine, model);
    const other = play('lma-6', 30);
    evaluateLearned(other.state, other.sides[1]!, other.engine, constant(2));
    const second = evaluateLearned(view, a, engine, model);
    expect(Object.is(first, second)).toBe(true);
    expect(view).toEqual(viewBefore);
    expect(model).toEqual(modelBefore);
    expect(Object.isFrozen(model)).toBe(true);
    expect(Object.isFrozen(model.weights)).toBe(true);
  });

  it('[VAL-002] a different model gives a different value (the model is read)', () => {
    const { engine, state, sides } = play('lma-6', 60);
    const a = evaluateLearned(state, sides[0]!, engine, constant(1));
    const b = evaluateLearned(state, sides[0]!, engine, constant(-1));
    expect(a).not.toBe(b);
  });

  it('[VAL-002] the value for a seat does not depend on whose Player Turn it is: flipping view.attacker changes nothing', () => {
    const model = busy();
    for (const id of ['sk-s7', 'sk-s31', 'lma-6']) {
      const { engine, state, sides } = play(id, 40);
      const flipped = { ...state, attacker: state.sides.find((s) => s !== state.attacker)! };
      for (const side of sides) expect(Object.is(evaluateLearned(flipped, side, engine, model), evaluateLearned(state, side, engine, model))).toBe(true);
      // And the scenario attacker gets 2p - 1.
      const att = scenarioAttacker(statics(engine.env(state)).scenario);
      const p = predictAttackerWin(valueFeatures(state, att, engine), model);
      expect(evaluateLearned(state, att, engine, model)).toBe(2 * p - 1);
    }
  });

  it('[VAL-002] never returns -0: a probability of exactly 0.5 is +0 for both seats', () => {
    const { engine, state, sides } = play('sk-s7', 40);
    for (const side of sides) expect(Object.is(evaluateLearned(state, side, engine, constant(0)), 0)).toBe(true);
  });
});
