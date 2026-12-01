import { describe, expect, it } from 'vitest';
import { ACTION_TYPES, CANDIDATE_FEATURE_NAMES, CONTEXT_FEATURE_NAMES, loadImitationModel, scoreCandidates } from '../src/imitation';
import { imitationModelJson, type FixtureTensor, type ImitationFixtureOptions } from './imitationModelFixture';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const C = CONTEXT_FEATURE_NAMES.length;
const D = CANDIDATE_FEATURE_NAMES.length;

/** The hand-computable model: zero weights except the entries set below (see the computation in the test). */
function tinyModel() {
  const j = imitationModelJson({ zero: true, contextHidden: [2], embeddingDim: 2, candidateHidden: [2], headHidden: [2] }) as Json;
  const w = (name: string): number[] => (j['weights'][name] as FixtureTensor).data;
  j['normalization'].context.mean[0] = 1;
  j['normalization'].context.std[0] = 2;
  j['normalization'].candidate.mean[0] = 1;
  j['normalization'].candidate.std[0] = 2;
  j['normalization'].candidate.mean[1] = 0.5;
  j['normalization'].candidate.std[1] = 0.25;
  // context encoder: W [2, C]
  w('contextEncoder.0.weight')[0 * C + 0] = 1;
  w('contextEncoder.0.weight')[0 * C + 1] = 0.5;
  w('contextEncoder.0.weight')[1 * C + 1] = -1;
  w('contextEncoder.0.bias').splice(0, 2, 0.25, 0.5);
  // type embedding [vocab, 2]
  w('typeEmbedding.weight').splice(3 * 2, 2, 1, -2);
  w('typeEmbedding.weight').splice(7 * 2, 2, 0.5, 0.25);
  // candidate encoder: W [2, D]
  w('candidateEncoder.0.weight')[0 * D + 0] = 2;
  w('candidateEncoder.0.weight')[0 * D + 1] = 1;
  w('candidateEncoder.0.weight')[1 * D + 0] = -1;
  w('candidateEncoder.0.weight')[1 * D + 1] = 0.5;
  w('candidateEncoder.0.bias').splice(0, 2, 0, 0.5);
  // head: [ctx0, ctx1, e0, e1, c0, c1]
  w('head.0.weight').splice(0, 6, 1, 1, 1, 1, 1, 1);
  w('head.0.weight').splice(6, 6, 0, 0, -1, 0, 1, 0);
  w('head.0.bias').splice(0, 2, 0, 0.5);
  w('head.1.weight').splice(0, 2, 1, 2);
  w('head.1.bias').splice(0, 1, 0.25);
  return loadImitationModel(j);
}

const ctx = (): number[] => {
  const x = new Array<number>(C).fill(0);
  x[0] = 2;
  x[1] = 4;
  return x;
};
const num = (a: number, b: number): number[] => {
  const x = new Array<number>(D).fill(0);
  x[0] = a;
  x[1] = b;
  return x;
};

describe('[IMP-003] scoreCandidates forward pass', () => {
  it('[IMP-003] a hand-computed model: the logits equal the formulas to 1e-12', () => {
    // norm_ctx: x0 = (2-1)/2 = 0.5, x1 = 4. ctx = relu([1*0.5 + 0.5*4 + 0.25, -4 + 0.5]) = [2.75, 0]
    // cand A (type 3, numeric [3, 1]): norm = [1, 2]; enc = relu([2+2, -1+1+0.5]) = [4, 0.5]; emb = [1, -2]
    //   head in = [2.75, 0, 1, -2, 4, 0.5]; h = relu([6.25, -1+4+0.5]) = [6.25, 3.5]; logit = 6.25 + 2*3.5 + 0.25 = 13.5
    // cand B (type 7, numeric [-1, 0.5]): norm = [-1, 0]; enc = relu([-2, 1+0.5]) = [0, 1.5]; emb = [0.5, 0.25]
    //   head in = [2.75, 0, 0.5, 0.25, 0, 1.5]; h = relu([5, -0.5+0+0.5]) = [5, 0]; logit = 5 + 0 + 0.25 = 5.25
    // cand C (type 3, numeric [-1, 0.5]): enc = [0, 1.5]; head in = [2.75, 0, 1, -2, 0, 1.5]; h = relu([3.25, -1+0+0.5]) = [3.25, 0]; logit = 3.5
    const m = tinyModel();
    const out = scoreCandidates(
      ctx(),
      [
        { typeIndex: 3, numeric: num(3, 1) },
        { typeIndex: 7, numeric: num(-1, 0.5) },
        { typeIndex: 3, numeric: num(-1, 0.5) },
      ],
      m,
    );
    expect(out.length).toBe(3);
    expect(Math.abs(out[0]! - 13.5)).toBeLessThan(1e-12);
    expect(Math.abs(out[1]! - 5.25)).toBeLessThan(1e-12);
    expect(Math.abs(out[2]! - 3.5)).toBeLessThan(1e-12);
  });

  it('[IMP-003] relu is applied after every encoder layer and the last head layer is linear (a negative logit stays negative)', () => {
    const j = imitationModelJson({ zero: true, contextHidden: [1], embeddingDim: 1, candidateHidden: [1], headHidden: [1] }) as Json;
    (j['weights']['head.1.bias'] as FixtureTensor).data[0] = -3;
    const out = scoreCandidates(new Array<number>(C).fill(0), [{ typeIndex: 0, numeric: new Array<number>(D).fill(0) }], loadImitationModel(j));
    expect(out).toEqual([-3]);
  });

  it('[IMP-003] permutation: shuffled candidates give the same logits in the shuffled order, exactly', () => {
    const m = loadImitationModel(imitationModelJson({ seed: 7 }));
    const cands = Array.from({ length: 9 }, (_, i) => ({
      typeIndex: (i * 7) % ACTION_TYPES.length,
      numeric: Array.from({ length: D }, (_, k) => Math.sin(i * 3 + k) * 2),
    }));
    const x = Array.from({ length: C }, (_, k) => Math.cos(k) * 3);
    const base = scoreCandidates(x, cands, m);
    const perm = [4, 8, 0, 2, 7, 1, 6, 3, 5];
    const shuffled = scoreCandidates(x, perm.map((p) => cands[p]!), m);
    perm.forEach((p, i) => {
      expect(Math.abs(shuffled[i]! - base[p]!)).toBeLessThan(1e-9);
      expect(shuffled[i]).toBe(base[p]);
    });
    expect(new Set(base).size).toBeGreaterThan(1);
  });

  it('[IMP-003] purity: two calls are bit-identical and neither the inputs nor the model change', () => {
    const j = imitationModelJson({ seed: 3 });
    const m = loadImitationModel(j);
    const hashBefore = m.hash;
    const w0 = m.head[0]!.weight.slice();
    const x = Object.freeze(Array.from({ length: C }, (_, k) => k / 7 - 1));
    const cands = Object.freeze(
      Array.from({ length: 5 }, (_, i) => Object.freeze({ typeIndex: i + 1, numeric: Object.freeze(Array.from({ length: D }, (_, k) => (i - k) / 3)) })),
    );
    const a = scoreCandidates(x, cands, m);
    const b = scoreCandidates(x, cands, m);
    expect(a.length).toBe(5);
    a.forEach((v, i) => expect(Object.is(v, b[i])).toBe(true));
    expect(a).not.toBe(b);
    expect(Array.from(m.head[0]!.weight)).toEqual(Array.from(w0));
    expect(loadImitationModel(j).hash).toBe(hashBefore);
    expect(Object.isFrozen(m)).toBe(true);
    // a call with another context in between does not leak scratch state
    scoreCandidates(Array.from({ length: C }, () => 5), [{ typeIndex: 2, numeric: new Array<number>(D).fill(9) }], m);
    const c = scoreCandidates(x, cands, m);
    c.forEach((v, i) => expect(Object.is(v, a[i])).toBe(true));
  });

  it('[IMP-003] normalization: a std below 1e-6 is clamped to 1e-6 (a std of 0 does not divide by zero)', () => {
    const j = imitationModelJson({ zero: true, contextHidden: [1], embeddingDim: 1, candidateHidden: [1], headHidden: [1] }) as Json;
    const w = (name: string): number[] => (j['weights'][name] as FixtureTensor).data;
    j['normalization'].candidate.mean[0] = 1;
    j['normalization'].candidate.std[0] = 0;
    j['normalization'].candidate.mean[1] = 0;
    j['normalization'].candidate.std[1] = Math.fround(1e-9);
    w('candidateEncoder.0.weight')[0] = Math.fround(1e-6); // picks numeric[0]
    w('candidateEncoder.0.weight')[1] = Math.fround(1e-6); // picks numeric[1]
    w('head.0.weight')[2] = 1; // [ctx0, emb0, cand0]
    w('head.1.weight')[0] = 1;
    const m = loadImitationModel(j);
    const run = (a: number, b: number): number => scoreCandidates(new Array<number>(C).fill(0), [{ typeIndex: 0, numeric: num(a, b) }], m)[0]!;
    // enc = 1e-6 * ((a - 1)/1e-6 + b/1e-6) = (a - 1) + b (the weight 1e-6 is rounded to float32: tolerance 1e-6)
    expect(Math.abs(run(3, 0.5) - 2.5)).toBeLessThan(1e-6);
    expect(Math.abs(run(1, 0))).toBeLessThan(1e-12);
    expect(Number.isFinite(run(5, 5))).toBe(true);
    // the same std exactly at the floor behaves identically
    j['normalization'].candidate.std[0] = Math.fround(1e-6);
    j['normalization'].candidate.std[1] = Math.fround(1e-6);
    const m2 = loadImitationModel(j);
    expect(scoreCandidates(new Array<number>(C).fill(0), [{ typeIndex: 0, numeric: num(3, 0.5) }], m2)[0]).toBe(run(3, 0.5));
  });

  it('[IMP-003] a type index outside [0, vocab) throws a clear error, as does a non-integer one', () => {
    const m = loadImitationModel(imitationModelJson());
    const numeric = new Array<number>(D).fill(0);
    const x = new Array<number>(C).fill(0);
    expect(() => scoreCandidates(x, [{ typeIndex: ACTION_TYPES.length, numeric }], m)).toThrow(new RegExp(`typeIndex.*${ACTION_TYPES.length}`));
    expect(() => scoreCandidates(x, [{ typeIndex: -1, numeric }], m)).toThrow(/typeIndex.*-1/);
    expect(() => scoreCandidates(x, [{ typeIndex: 1.5, numeric }], m)).toThrow(/typeIndex/);
    expect(() => scoreCandidates(x, [{ typeIndex: 0, numeric }, { typeIndex: 999, numeric }], m)).toThrow(/candidate 1.*typeIndex.*999/);
    expect(() => scoreCandidates(x, [{ typeIndex: 0, numeric }], m)).not.toThrow();
  });

  it('[IMP-003] wrong vector lengths throw; an empty candidate list returns []', () => {
    const m = loadImitationModel(imitationModelJson());
    const numeric = new Array<number>(D).fill(0);
    const x = new Array<number>(C).fill(0);
    expect(() => scoreCandidates(new Array<number>(C - 1).fill(0), [{ typeIndex: 0, numeric }], m)).toThrow(/context/);
    expect(() => scoreCandidates(new Array<number>(C + 1).fill(0), [{ typeIndex: 0, numeric }], m)).toThrow(/context/);
    expect(() => scoreCandidates(x, [{ typeIndex: 0, numeric: numeric.slice(1) }], m)).toThrow(/candidate 0.*numeric/);
    expect(() => scoreCandidates(x, [{ typeIndex: 0, numeric }, { typeIndex: 0, numeric: [...numeric, 0] }], m)).toThrow(/candidate 1.*numeric/);
    expect(scoreCandidates(x, [], m)).toEqual([]);
    expect(() => scoreCandidates(new Array<number>(C - 1).fill(0), [], m)).toThrow(/context/);
  });

  it('[IMP-003] typed arrays are accepted as vectors', () => {
    const m = loadImitationModel(imitationModelJson({ seed: 5 }));
    const x = Array.from({ length: C }, (_, k) => k * 0.25);
    const n = Array.from({ length: D }, (_, k) => k * 0.5);
    const a = scoreCandidates(x, [{ typeIndex: 4, numeric: n }], m);
    const b = scoreCandidates(Float64Array.from(x), [{ typeIndex: 4, numeric: Float64Array.from(n) }], m);
    expect(b).toEqual(a);
  });
});

/**
 * An independent, deliberately naive reference of the formulas of the model.ts header, working on the JSON document: one
 * plain loop nest per layer over `W[out][in]` (row-major data), the head input is built as a real concatenation. It shares no
 * code with forward.ts.
 */
function referenceScores(
  j: Json,
  contextVector: number[],
  candidates: { typeIndex: number; numeric: number[] }[],
): number[] {
  const W = (name: string): number[][] => {
    const t = j['weights'][name] as FixtureTensor;
    const [rows, cols] = t.shape as [number, number];
    const m: number[][] = [];
    for (let r = 0; r < rows; r++) m.push(t.data.slice(r * cols, (r + 1) * cols));
    return m;
  };
  const dense = (prefix: string, i: number, x: number[], relu: boolean): number[] => {
    const w = W(`${prefix}.${i}.weight`);
    const b = (j['weights'][`${prefix}.${i}.bias`] as FixtureTensor).data;
    const y: number[] = [];
    for (let r = 0; r < w.length; r++) {
      let acc = b[r]!;
      for (let k = 0; k < x.length; k++) acc += w[r]![k]! * x[k]!;
      y.push(relu ? Math.max(acc, 0) : acc);
    }
    return y;
  };
  const mlp = (prefix: string, n: number, x: number[]): number[] => {
    let v = x;
    for (let i = 0; i < n; i++) v = dense(prefix, i, v, true);
    return v;
  };
  const standardise = (x: number[], nm: { mean: number[]; std: number[] }): number[] =>
    x.map((v, i) => (v - nm.mean[i]!) / Math.max(nm.std[i]!, 1e-6));
  const arch = j['architecture'];
  const ctx = mlp('contextEncoder', arch.contextEncoder.length, standardise(contextVector, j['normalization'].context));
  const emb = j['weights']['typeEmbedding.weight'] as FixtureTensor;
  const dim = emb.shape[1]!;
  return candidates.map((c) => {
    const enc = mlp('candidateEncoder', arch.candidateEncoder.length, standardise(c.numeric, j['normalization'].candidate));
    let v = [...ctx, ...emb.data.slice(c.typeIndex * dim, (c.typeIndex + 1) * dim), ...enc];
    const nh = arch.head.length as number;
    for (let i = 0; i < nh; i++) v = dense('head', i, v, i < nh - 1);
    return v[0]!;
  });
}

function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('[IMP-003] scoreCandidates against an independent naive reference (multi-layer architectures)', () => {
  const architectures: [string, ImitationFixtureOptions][] = [
    ['2-layer encoders, 3-layer head', { contextHidden: [16, 8], candidateHidden: [12, 8], headHidden: [10, 6] }],
    ['2-layer encoders, 4-layer head', { contextHidden: [10, 6], candidateHidden: [8, 6], headHidden: [11, 9, 7] }],
    ['3-layer encoders, 3-layer head', { contextHidden: [16, 12, 8], candidateHidden: [14, 10, 6], headHidden: [9, 5], embeddingDim: 3 }],
    ['1-layer encoders, 1-layer head (head input straight to one logit)', { contextHidden: [7], candidateHidden: [5], headHidden: [], embeddingDim: 6 }],
    ['1-layer encoders, 2-layer head', { contextHidden: [6], candidateHidden: [9], headHidden: [4] }],
    ['default sizes', {}],
  ];

  for (const [title, opts] of architectures) {
    it(`[IMP-003] ${title}: logits equal the reference within 1e-9 (clamped stds, all context outputs active, several types)`, () => {
      for (const seed of [1, 2, 3, 4]) {
        const j = imitationModelJson({ ...opts, seed }) as Json;
        // every context output is positive: dropping or mis-reading any of them changes the logits
        const lastCtx = j['architecture'].contextEncoder.length - 1;
        const bias = (j['weights'][`contextEncoder.${lastCtx}.bias`] as FixtureTensor).data;
        for (let k = 0; k < bias.length; k++) bias[k] = Math.fround(1 + k / 10);
        // std entries of 0 and 1e-9 (both clamp to 1e-6) on the context side and on the candidate side
        j['normalization'].context.std[0] = 0;
        j['normalization'].context.std[1] = Math.fround(1e-9);
        j['normalization'].candidate.std[0] = 0;
        j['normalization'].candidate.std[2] = Math.fround(1e-9);
        const m = loadImitationModel(j);

        const rnd = seededRandom(seed * 101);
        const x = Array.from({ length: C }, (_, k) => (rnd() - 0.5) * 6 + j['normalization'].context.mean[k]);
        x[0] = j['normalization'].context.mean[0] + 3e-6; // (x - mean) / 1e-6 = 3 under the clamp
        x[1] = j['normalization'].context.mean[1] - 2e-6;
        const cands = Array.from({ length: 6 }, (_, i) => {
          const numeric = Array.from({ length: D }, (_, k) => (rnd() - 0.5) * 6 + j['normalization'].candidate.mean[k]);
          numeric[0] = j['normalization'].candidate.mean[0] + (i + 1) * 1e-6;
          numeric[2] = j['normalization'].candidate.mean[2] - 1.5e-6;
          return { typeIndex: (i * 11 + seed) % ACTION_TYPES.length, numeric };
        });
        expect(new Set(cands.map((c) => c.typeIndex)).size).toBe(6);
        const got = scoreCandidates(x, cands, m);
        const want = referenceScores(j, x, cands);
        expect(got.length).toBe(want.length);
        got.forEach((v, i) => {
          expect(Number.isFinite(v)).toBe(true);
          expect(Math.abs(v - want[i]!)).toBeLessThan(1e-9);
        });
        expect(new Set(want.map((v) => v.toFixed(6))).size).toBeGreaterThan(1);
      }
    });
  }
});
