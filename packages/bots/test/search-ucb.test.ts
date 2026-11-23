import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ucbSearch, validateUcbConfig } from '../src/search/ucb';
import type { UcbEvaluator } from '../src/search/ucb';

/** A scripted evaluator: records every call and returns `value(path, rolloutIndex)`. */
function scripted(value: (path: readonly number[], k: number) => number): { evaluator: UcbEvaluator; calls: Array<{ path: number[]; k: number }> } {
  const calls: Array<{ path: number[]; k: number }> = [];
  return {
    calls,
    evaluator: (path, k) => {
      calls.push({ path: [...path], k });
      return value(path, k);
    },
  };
}

/** Deterministic noise in [-amp, amp] that depends only on its inputs. */
const noise = (path: readonly number[], k: number, amp = 0.2): number => {
  let h = 2166136261;
  for (const x of [...path, k]) h = Math.imul(h ^ (x + 1), 16777619) >>> 0;
  return ((h % 2001) / 1000 - 1) * amp;
};

describe('[SRC-002] configuration of the search', () => {
  it('Budget below the preset count is rejected, and the error names `sims`', async () => {
    const { evaluator, calls } = scripted(() => 0);
    await expect(ucbSearch({ presetCount: 2, sims: 1, depthTurns: 1 }, evaluator)).rejects.toThrow(/sims/);
    await expect(ucbSearch({ presetCount: 2, sims: 3, depthTurns: 2 }, evaluator)).rejects.toThrow(/sims/);
    expect(() => validateUcbConfig({ presetCount: 2, sims: 1, depthTurns: 1 })).toThrow(/sims/);
    expect(calls).toHaveLength(0);
  });

  it('accepts exactly presets^depthTurns simulations and 0', () => {
    expect(() => validateUcbConfig({ presetCount: 2, sims: 2, depthTurns: 1 })).not.toThrow();
    expect(() => validateUcbConfig({ presetCount: 2, sims: 4, depthTurns: 2 })).not.toThrow();
    expect(() => validateUcbConfig({ presetCount: 3, sims: 9, depthTurns: 2 })).not.toThrow();
    expect(() => validateUcbConfig({ presetCount: 3, sims: 0, depthTurns: 2 })).not.toThrow();
    expect(() => validateUcbConfig({ presetCount: 3, sims: 8, depthTurns: 2 })).toThrow(/sims/);
  });

  it('rejects sims that is not a whole non-negative number, depthTurns outside {1, 2}, a bad preset count or exploration', () => {
    for (const sims of [-1, 2.5, Number.NaN, Infinity]) expect(() => validateUcbConfig({ presetCount: 2, sims, depthTurns: 1 })).toThrow(/sims/);
    for (const depthTurns of [0, 3, 1.5, Number.NaN]) expect(() => validateUcbConfig({ presetCount: 2, sims: 8, depthTurns: depthTurns as 1 })).toThrow(/depthTurns/);
    for (const presetCount of [0, -1, 1.5, Number.NaN]) expect(() => validateUcbConfig({ presetCount, sims: 8, depthTurns: 1 })).toThrow(/presetCount/);
    for (const exploration of [-0.1, Number.NaN, Infinity]) expect(() => validateUcbConfig({ presetCount: 2, sims: 8, depthTurns: 1, exploration })).toThrow(/exploration/);
  });

  it('Exact budget: sims 32 makes exactly 32 evaluator calls and reports 32 evaluations', async () => {
    const { evaluator, calls } = scripted((p, k) => noise(p, k));
    const r = (await ucbSearch({ presetCount: 3, sims: 32, depthTurns: 1 }, evaluator))!;
    expect(calls).toHaveLength(32);
    expect(r.evaluations).toBe(32);
    expect(r.visits.reduce((a, b) => a + b, 0)).toBe(32);
    const depth2 = scripted((p, k) => noise(p, k));
    const r2 = (await ucbSearch({ presetCount: 3, sims: 32, depthTurns: 2 }, depth2.evaluator))!;
    expect(depth2.calls).toHaveLength(32);
    expect(r2.evaluations).toBe(32);
    expect(r2.visits.reduce((a, b) => a + b, 0)).toBe(32);
  });

  it('sims 0 means no search: it returns null and never calls the evaluator', async () => {
    const { evaluator, calls } = scripted(() => 1);
    expect(await ucbSearch({ presetCount: 2, sims: 0, depthTurns: 1 }, evaluator)).toBeNull();
    expect(await ucbSearch({ presetCount: 2, sims: 0, depthTurns: 2 }, evaluator)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('is pure: no Math.random, no clock, no module state', () => {
    const src = readFileSync(new URL('../src/search/ucb.ts', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(src).not.toMatch(/Math\.random|Date\.now|new Date\(|performance\./);
    expect(src).not.toMatch(/^(let|var) /m);
  });

  it('Reproducible decision: the same scripted noise twice gives the same visits, means and choice, whatever ran in between', async () => {
    const config = { presetCount: 3, sims: 40, depthTurns: 1 } as const;
    const run = async (): Promise<unknown> => ucbSearch(config, scripted((p, k) => [0.1, 0.3, 0.2][p[0]!]! + noise(p, k, 0.4)).evaluator);
    const first = await run();
    await ucbSearch({ presetCount: 2, sims: 6, depthTurns: 2 }, scripted((p, k) => noise(p, k)).evaluator);
    expect(await run()).toEqual(first);
    const d2 = async (): Promise<unknown> => ucbSearch({ presetCount: 3, sims: 50, depthTurns: 2 }, scripted((p, k) => p[0]! * 0.1 + p[1]! * 0.05 + noise(p, k, 0.3)).evaluator);
    expect(await d2()).toEqual(await d2());
  });
});

describe('[SRC-005] UCB1 over presets', () => {
  it('Picks the winning preset: the strictly better preset gets the most visits and is chosen', async () => {
    for (const best of [0, 1, 2]) {
      const { evaluator } = scripted((p) => (p[0] === best ? 0.8 : 0.2));
      const r = (await ucbSearch({ presetCount: 3, sims: 30, depthTurns: 1 }, evaluator))!;
      expect(r.choice).toBe(best);
      expect(r.visits[best]).toBe(Math.max(...r.visits));
      expect(r.means[best]).toBeCloseTo(0.8, 12);
    }
  });

  it('tries every preset once, in index order, before any is tried twice', async () => {
    const { evaluator, calls } = scripted((p, k) => noise(p, k));
    await ucbSearch({ presetCount: 4, sims: 20, depthTurns: 1 }, evaluator);
    expect(calls.slice(0, 4).map((c) => c.path)).toEqual([[0], [1], [2], [3]]);
    for (const c of calls) expect(c.path).toHaveLength(1);
  });

  it('with exactly one simulation per preset it tries each once and nothing else', async () => {
    const { evaluator, calls } = scripted(() => 0.5);
    const r = (await ucbSearch({ presetCount: 3, sims: 3, depthTurns: 1 }, evaluator))!;
    expect(calls.map((c) => c.path[0])).toEqual([0, 1, 2]);
    expect(r.visits).toEqual([1, 1, 1]);
  });

  it('selects by mean + exploration * sqrt(ln N / n): the first selection after the initial round is computed by hand', async () => {
    // After the initial round: means 0.5 and 0.4, one visit each, N = 2: bonus equal, so the higher mean (preset 0) is next.
    const a = scripted((p) => (p[0] === 0 ? 0.5 : 0.4));
    await ucbSearch({ presetCount: 2, sims: 3, depthTurns: 1 }, a.evaluator);
    expect(a.calls[2]!.path).toEqual([0]);
    // Preset 1 is worse by 0.1 but is tried again once the bonus of preset 0 (visited twice) has shrunk enough:
    // 0.5 + c * sqrt(ln 3 / 2) = 0.5 + 0.741 c   against   0.4 + c * sqrt(ln 3 / 1) = 0.4 + 1.048 c: preset 1 wins for c > 0.326.
    const hi = scripted((p) => (p[0] === 0 ? 0.5 : 0.4));
    await ucbSearch({ presetCount: 2, sims: 4, depthTurns: 1, exploration: 0.4 }, hi.evaluator);
    expect(hi.calls[3]!.path).toEqual([1]);
    const lo = scripted((p) => (p[0] === 0 ? 0.5 : 0.4));
    await ucbSearch({ presetCount: 2, sims: 4, depthTurns: 1, exploration: 0.3 }, lo.evaluator);
    expect(lo.calls[3]!.path).toEqual([0]);
  });

  it('the exploration constant defaults to sqrt(2) and steers the search', async () => {
    const value = (p: readonly number[], k: number): number => [0.5, 0.45][p[0]!]! + noise(p, k, 0.1);
    const config = { presetCount: 2, sims: 40, depthTurns: 1 } as const;
    const dflt = await ucbSearch(config, scripted(value).evaluator);
    const explicit = await ucbSearch({ ...config, exploration: Math.SQRT2 }, scripted(value).evaluator);
    const greedy = await ucbSearch({ ...config, exploration: 0 }, scripted(value).evaluator);
    const wild = await ucbSearch({ ...config, exploration: 1e6 }, scripted(value).evaluator);
    expect(dflt).toEqual(explicit);
    // No exploration: every simulation after the initial round goes to the preset with the best mean at that moment.
    expect(Math.max(...greedy!.visits)).toBeGreaterThan(Math.max(...dflt!.visits));
    // Enormous exploration: the visits are balanced (the least visited preset is always next).
    expect(wild!.visits).toEqual([20, 20]);
  });

  it('the final choice is the preset with the highest mean, not the most visited one', async () => {
    // Preset 0 looks great once (0.9, rollout 0) and is worth 0.1 afterwards; preset 1 is worth 0.5. By hand with exploration 1:
    // rollout 0 and 1 evaluate each preset; preset 0 (1.733 against 1.533) gets rollout 2 and drops to mean 0.5; preset 1 (1.548
    // against 1.241) gets rollout 3; the scores tie at 1.333 and the lowest index gets rollout 4 (mean 0.367).
    const { evaluator, calls } = scripted((p, k) => (p[0] === 0 ? (k === 0 ? 0.9 : 0.1) : 0.5));
    const r = (await ucbSearch({ presetCount: 2, sims: 5, depthTurns: 1, exploration: 1 }, evaluator))!;
    expect(calls.map((c) => c.path[0])).toEqual([0, 1, 0, 1, 0]);
    expect(r.visits).toEqual([3, 2]);
    expect(r.means[0]).toBeCloseTo(1.1 / 3, 12);
    expect(r.means[1]).toBeCloseTo(0.5, 12);
    expect(r.choice).toBe(1);
  });

  it('ties are broken by the lowest index, in selection and in the final choice', async () => {
    const { evaluator, calls } = scripted(() => 0.5);
    const r = (await ucbSearch({ presetCount: 3, sims: 4, depthTurns: 1 }, evaluator))!;
    expect(calls[3]!.path).toEqual([0]);
    expect(r.choice).toBe(0);
    const flat = (await ucbSearch({ presetCount: 3, sims: 12, depthTurns: 1 }, scripted(() => 0.25).evaluator))!;
    expect(flat.choice).toBe(0);
    const tied = (await ucbSearch({ presetCount: 3, sims: 3, depthTurns: 1 }, scripted((p) => (p[0] === 0 ? 0 : 1)).evaluator))!;
    expect(tied.choice).toBe(1);
  });

  it('a single preset is searched like any other (the caller decides whether that is worth it)', async () => {
    const r = (await ucbSearch({ presetCount: 1, sims: 5, depthTurns: 1 }, scripted(() => 0.3).evaluator))!;
    expect(r).toEqual({ choice: 0, visits: [5], means: [expect.closeTo(0.3, 12)], evaluations: 5 });
  });

  it('awaits an asynchronous evaluator one rollout at a time', async () => {
    let running = 0;
    let maxRunning = 0;
    const evaluator: UcbEvaluator = async (p, k) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      running--;
      return p[0] === 1 ? 0.9 : noise(p, k);
    };
    const r = (await ucbSearch({ presetCount: 2, sims: 12, depthTurns: 1 }, evaluator))!;
    expect(r.choice).toBe(1);
    expect(maxRunning).toBe(1);
  });

  it('an evaluator that throws (an abort) stops the search with that error', async () => {
    let n = 0;
    const evaluator: UcbEvaluator = () => {
      if (++n === 5) throw new Error('aborted');
      return 0.5;
    };
    await expect(ucbSearch({ presetCount: 2, sims: 20, depthTurns: 1 }, evaluator)).rejects.toThrow('aborted');
    expect(n).toBe(5);
  });
});

describe('[SRC-005] depth 2', () => {
  it('tries every ordered pair of presets once, in index order, and the paths have one preset per own Player Turn', async () => {
    const { evaluator, calls } = scripted((p, k) => noise(p, k));
    const r = (await ucbSearch({ presetCount: 3, sims: 9, depthTurns: 2 }, evaluator))!;
    expect(calls.map((c) => c.path)).toEqual([[0, 0], [0, 1], [0, 2], [1, 0], [1, 1], [1, 2], [2, 0], [2, 1], [2, 2]]);
    expect(r.visits).toEqual([3, 3, 3]);
    expect(Number.isInteger(r.choice) && r.choice >= 0 && r.choice < 3).toBe(true);
  });

  it('after the initial round it selects the first preset by UCB1 over the first presets and the second one by UCB1 inside it (by hand)', async () => {
    // Pair values: [0,0]=0 [0,1]=0 [1,0]=0.5 [1,1]=1. After the round the first presets have means 0 and 0.75, two visits each, N = 4:
    // 0 + sqrt2 * sqrt(ln4 / 2) = 1.177 against 0.75 + 1.177: first preset 1. Inside it the pairs have means 0.5 and 1, one visit
    // each, N = 2: equal bonus, so the better one, [1,1].
    const table: Record<string, number> = { '0,0': 0, '0,1': 0, '1,0': 0.5, '1,1': 1 };
    const { evaluator, calls } = scripted((p) => table[p.join(',')]!);
    const r = (await ucbSearch({ presetCount: 2, sims: 5, depthTurns: 2 }, evaluator))!;
    expect(calls[4]!.path).toEqual([1, 1]);
    expect(r.visits).toEqual([2, 3]);
    expect(r.means[0]).toBeCloseTo(0, 12);
    expect(r.means[1]).toBeCloseTo((0.5 + 1 + 1) / 3, 12);
    expect(r.choice).toBe(1);
  });

  it('Picks the winning first preset when the best pair is under it, and spends most simulations on that pair', async () => {
    const { evaluator, calls } = scripted((p) => (p[0] === 2 && p[1] === 1 ? 0.9 : 0.2));
    const r = (await ucbSearch({ presetCount: 3, sims: 60, depthTurns: 2 }, evaluator))!;
    expect(r.choice).toBe(2);
    expect(r.visits[2]).toBe(Math.max(...r.visits));
    const best = calls.filter((c) => c.path[0] === 2 && c.path[1] === 1).length;
    expect(best).toBeGreaterThan(calls.filter((c) => c.path[0] === 2 && c.path[1] !== 1).length / 2);
  });

  it('the final choice at depth 2 is the first preset with the highest mean over all its simulations, not the most visited one', async () => {
    // Under first preset 0 only the very first visit of the pair [0,0] is good (0.9, later 0.1); first preset 1 is worth 0.5. After the four
    // initial pairs both have mean 0.5 and the tie goes to preset 0, whose mean then falls to 0.367 with three visits.
    const { evaluator } = scripted((p, k) => (p[0] === 0 ? (p[1] === 0 && k === 0 ? 0.9 : 0.1) : 0.5));
    const r = (await ucbSearch({ presetCount: 2, sims: 5, depthTurns: 2 }, evaluator))!;
    expect(r.visits).toEqual([3, 2]);
    expect(r.means[0]).toBeCloseTo(1.1 / 3, 12);
    expect(r.choice).toBe(1);
  });
});

describe('[SRC-003] rollout indices (common random numbers)', () => {
  it('the rollout index is per macro-action: the j-th visit of every preset (depth 2: every ordered pair) gets index j', async () => {
    for (const depthTurns of [1, 2] as const) {
      const { evaluator, calls } = scripted((p, k) => noise(p, k));
      await ucbSearch({ presetCount: 3, sims: 40, depthTurns }, evaluator);
      expect(calls).toHaveLength(40);
      const seen = new Map<string, number[]>();
      for (const c of calls) seen.set(c.path.join(','), [...(seen.get(c.path.join(',')) ?? []), c.k]);
      for (const indices of seen.values()) expect(indices).toEqual(indices.map((_, j) => j));
      // The first round gives index 0 to every preset (pair) ...
      const round = 3 ** depthTurns;
      expect(calls.slice(0, round).map((c) => c.k)).toEqual(Array(round).fill(0));
      // ... and later visits to different macro-actions share indices, so their rollouts see the same dice.
      const shared = [...seen.values()].filter((v) => v.length > 1);
      expect(shared.length).toBeGreaterThan(1);
      expect(Math.max(...[...seen.values()].map((v) => v.length))).toBeGreaterThan(1);
    }
  });

  it('with one visit per preset every preset is evaluated at rollout index 0 (the same dice)', async () => {
    const { evaluator, calls } = scripted(() => 0.5);
    await ucbSearch({ presetCount: 4, sims: 4, depthTurns: 1 }, evaluator);
    expect(calls.map((c) => c.k)).toEqual([0, 0, 0, 0]);
  });
});

describe('[SRC-002] values of the evaluator', () => {
  it('a value that is not a finite number stops the search with a RangeError', async () => {
    for (const bad of [Number.NaN, Infinity, -Infinity]) {
      const { evaluator, calls } = scripted((_p, k) => (k === 1 ? bad : 0.5));
      await expect(ucbSearch({ presetCount: 2, sims: 8, depthTurns: 1 }, evaluator)).rejects.toThrow(RangeError);
      await expect(ucbSearch({ presetCount: 2, sims: 8, depthTurns: 1 }, scripted(() => bad).evaluator)).rejects.toThrow(/value/);
      expect(calls.length).toBeLessThan(8);
    }
  });
});
