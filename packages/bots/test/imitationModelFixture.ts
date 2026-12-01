import {
  ACTION_TYPES,
  CANDIDATE_FEATURE_NAMES,
  CANDIDATE_FEATURE_NAMES_V2,
  CONTEXT_FEATURE_NAMES,
  CONTEXT_FEATURE_NAMES_V2,
  FEATURE_SCHEMA,
  FEATURE_SCHEMA_V2,
} from '../src/imitation';

/** Shape and weights of a fixture model; every field is optional. */
export interface ImitationFixtureOptions {
  /** The feature schema the model is built for: 1 (default, `FEATURE_SCHEMA`) or 2 (`FEATURE_SCHEMA_V2`); it sets the name lists and the input sizes. */
  featureSchema?: 1 | 2;
  /** Seed of the deterministic weight generator (default 1). */
  seed?: number;
  /** Output widths of the context encoder layers (default [16, 8]). */
  contextHidden?: number[];
  /** Type embedding dimension (default 4). */
  embeddingDim?: number;
  /** Output widths of the candidate encoder layers (default [16, 8]). */
  candidateHidden?: number[];
  /** Hidden widths of the head, before the final one-logit layer (default [16]). */
  headHidden?: number[];
  /** PPO-001: hidden widths of an optional value head over the context embedding (the model gets a `value` section ending in one output; none: no `value` key). */
  valueHidden?: number[];
  /** All weights, biases and the embedding exactly 0, means 0 and stds 1 (a base for hand-computed models). */
  zero?: boolean;
}

export interface FixtureTensor {
  shape: number[];
  data: number[];
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A `value` section (PPO-001): relu layers `hidden` over a context embedding of width `ctxOut`, then one linear output; weights are row-major as nested rows `[out][in]`. */
export function valueSectionJson(ctxOut: number, hidden: number[], seed = 7, zero = false): { hidden: number[]; layers: { weights: number[][]; bias: number[] }[] } {
  const rand = mulberry32(seed);
  const outs = [...hidden, 1];
  let prev = ctxOut;
  const layers = outs.map((out) => {
    const scale = 1 / Math.sqrt(prev);
    const weights = Array.from({ length: out }, () => Array.from({ length: prev }, () => (zero ? 0 : Math.fround((rand() * 2 - 1) * scale))));
    const bias = Array.from({ length: out }, () => (zero ? 0 : Math.fround((rand() * 2 - 1) * 0.1)));
    prev = out;
    return { weights, bias };
  });
  return { hidden: [...hidden], layers };
}

/**
 * A valid model JSON (the format of `imitation/model.ts`) with the real feature dimensions, small hidden sizes and a seeded
 * deterministic weight generator (all values are float32-exact). Returns a fresh object on every call, so a test may
 * mutate it in place. `overrides` replaces top-level keys.
 */
export function imitationModelJson(opts: ImitationFixtureOptions = {}, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const rand = mulberry32(opts.seed ?? 1);
  const zero = opts.zero === true;
  const schema2 = opts.featureSchema === 2;
  const contextNames = schema2 ? CONTEXT_FEATURE_NAMES_V2 : CONTEXT_FEATURE_NAMES;
  const candidateNames = schema2 ? CANDIDATE_FEATURE_NAMES_V2 : CANDIDATE_FEATURE_NAMES;
  const ctxDim = contextNames.length;
  const candDim = candidateNames.length;
  const E = opts.embeddingDim ?? 4;
  const ctxOuts = opts.contextHidden ?? [16, 8];
  const candOuts = opts.candidateHidden ?? [16, 8];
  const headOuts = [...(opts.headHidden ?? [16]), 1];

  const chain = (first: number, outs: number[]): { in: number; out: number }[] => {
    const layers: { in: number; out: number }[] = [];
    let prev = first;
    for (const o of outs) {
      layers.push({ in: prev, out: o });
      prev = o;
    }
    return layers;
  };
  const contextEncoder = chain(ctxDim, ctxOuts);
  const candidateEncoder = chain(candDim, candOuts);
  const head = chain(ctxOuts[ctxOuts.length - 1]! + E + candOuts[candOuts.length - 1]!, headOuts);

  const tensor = (shape: number[], scale: number): FixtureTensor => {
    const n = shape.reduce((a, b) => a * b, 1);
    const data: number[] = [];
    for (let i = 0; i < n; i++) data.push(zero ? 0 : Math.fround((rand() * 2 - 1) * scale));
    return { shape, data };
  };
  const weights: Record<string, FixtureTensor> = {};
  const dense = (prefix: string, layers: { in: number; out: number }[]): void => {
    layers.forEach((l, i) => {
      weights[`${prefix}.${i}.weight`] = tensor([l.out, l.in], 1 / Math.sqrt(l.in));
      weights[`${prefix}.${i}.bias`] = tensor([l.out], 0.1);
    });
  };
  dense('contextEncoder', contextEncoder);
  weights['typeEmbedding.weight'] = tensor([ACTION_TYPES.length, E], 0.5);
  dense('candidateEncoder', candidateEncoder);
  dense('head', head);

  const norm = (n: number): { mean: number[]; std: number[] } => ({
    mean: Array.from({ length: n }, () => (zero ? 0 : Math.fround(rand() - 0.5))),
    std: Array.from({ length: n }, () => (zero ? 1 : Math.fround(0.5 + rand()))),
  });

  return {
    schema: 1,
    featureSchema: schema2 ? FEATURE_SCHEMA_V2 : FEATURE_SCHEMA,
    actionTypes: [...ACTION_TYPES],
    contextFeatureNames: [...contextNames],
    candidateFeatureNames: [...candidateNames],
    normalization: { context: norm(ctxDim), candidate: norm(candDim) },
    architecture: {
      activation: 'relu',
      contextEncoder,
      typeEmbedding: { vocab: ACTION_TYPES.length, dim: E },
      candidateEncoder,
      head,
    },
    weights,
    ...(opts.valueHidden === undefined ? {} : { value: valueSectionJson(ctxOuts[ctxOuts.length - 1]!, opts.valueHidden, (opts.seed ?? 1) + 1000, zero) }),
    provenance: {
      datasetHash: 'd'.repeat(64),
      seedPrefix: 'r5',
      games: 10,
      samples: 400,
      configHash: 'c'.repeat(64),
      libraries: { torch: '2.0.0', numpy: '1.26.0' },
      trainerCommit: 'abc1234',
      engineCommit: 'e'.repeat(40),
    },
    ...overrides,
  };
}
