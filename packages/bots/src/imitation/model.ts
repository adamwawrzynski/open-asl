/**
 * The imitation model artifact (IMP-002) and its validating loader. THIS COMMENT IS THE SINGLE SOURCE OF TRUTH of the format:
 * the Python trainer writes it, `loadImitationModel` reads it, `forward.ts` evaluates it.
 *
 * ```
 * {
 *   "schema": 1,
 *   "featureSchema": <1 | 2>,                // the feature schema the model was trained with (IMF-002)
 *   "actionTypes": [<string>...],            // = ACTION_TYPES
 *   "contextFeatureNames": [<string>...],    // = the context list of that schema: CONTEXT_FEATURE_NAMES (1) or CONTEXT_FEATURE_NAMES_V2 (2)
 *   "candidateFeatureNames": [<string>...],  // = the candidate list of that schema: CANDIDATE_FEATURE_NAMES (1) or CANDIDATE_FEATURE_NAMES_V2 (2)
 *   "normalization": {                       // inputs are standardised: (x - mean) / max(std, 1e-6)
 *     "context":   { "mean": [..ctxDim], "std": [..ctxDim] },
 *     "candidate": { "mean": [..candDim], "std": [..candDim] }
 *   },
 *   "architecture": {
 *     "activation": "relu",                  // the only allowed value in schema 1
 *     "contextEncoder":   [ {"in": ctxDim, "out": h1}, {"in": h1, "out": h2}, ... ],   // >= 1 dense layers, relu after EVERY layer
 *     "typeEmbedding":    { "vocab": ACTION_TYPES.length, "dim": E },
 *     "candidateEncoder": [ {"in": candDim, "out": g1}, ... ],                          // >= 1 dense layers, relu after EVERY layer
 *     "head":             [ {"in": h_last + E + g_last, "out": k1}, ..., {"in": k_last, "out": 1} ]   // relu after every layer except the last (linear, one logit)
 *   },
 *   "weights": {                             // each tensor: { "shape": [...], "data": [<number>...] } row-major
 *     "contextEncoder.0.weight": {shape:[out,in], data:[...]}, "contextEncoder.0.bias": {shape:[out], data:[...]}, ...,
 *     "typeEmbedding.weight": {shape:[vocab, dim], data:[...]},
 *     "candidateEncoder.0.weight": ..., "candidateEncoder.0.bias": ..., ...,
 *     "head.0.weight": ..., "head.0.bias": ...
 *   },
 *   "value": {                               // OPTIONAL (PPO-001, R6): a value head over the context embedding; absent = exactly the format above
 *     "hidden": [v1, v2, ...],               // widths of the hidden layers, possibly empty (a linear head)
 *     "layers": [ { "weights": [[..in]..out rows], "bias": [..out] }, ... ]   // hidden.length + 1 layers, relu after every layer except the last
 *   },
 *   "provenance": { "datasetHash": string, "seedPrefix": string, "games": number, "samples": number, "configHash": string,
 *                   "libraries": {...}, "trainerCommit": string, "engineCommit": string }
 * }
 * ```
 *
 * Dense layer: `y = W x + b` with `W` of shape `[out, in]` (PyTorch `nn.Linear` layout: `y_j = sum_i W[j][i] x_i + b_j`).
 * Score of candidate c in context x:
 *   `ctx   = relu-MLP_ctx(norm_ctx(x))`
 *   `cand  = concat(typeEmbedding[typeIndex_c], relu-MLP_cand(norm_cand(numeric_c)))`
 *   `logit_c = head(concat(ctx, cand))`
 * Value head (PPO-001): `value = valueMLP(ctx)` where `ctx` is the SAME context encoder output the policy head consumes (a single float; `forwardPolicyValue`).
 * Its layers use the dense layer of the policy: `y_j = sum_i weights[j][i] x_i + bias[j]` (`weights` as nested rows, row `j` = output `j`, the
 * row-major `[out, in]` of the tensors), float32-exact numbers as everywhere else. Layer 0 has `in` = the context encoder output width (the context
 * embedding width), layer `k` has `out` = `hidden[k]`, the last layer has ONE output; relu after every layer except the last. The loader names the first
 * difference: `value` is not an object, `hidden` is not a list of positive integers, `layers` is empty or has a count other than `hidden.length + 1`, a layer
 * is not `{weights, bias}`, a row count or row length or bias length that differs from the chain, a non-finite or non-float32 number. The value
 * parameters count in `weightCount` and in the `MAX_IMITATION_WEIGHTS` check (made from `hidden` before any row is read). `value` is part of the hashed
 * document (only when present, so a model without it keeps its hash). The `imit` bot never reads it.
 * The concatenation order is `[ctx, embedding, candidateEncoding]` (head `in` = ctxOut + E + candOut, in this order).
 * Values in `data` are JSON numbers that round-trip exactly to float32 (the loader stores float32 in `Float32Array`; the
 * forward pass accumulates in float64). The loader ENFORCES this: every tensor value and every `normalization` mean and std must
 * satisfy `Math.fround(x) === x` (so no overflow to Infinity, no underflow to 0 and no rounding); the writer must therefore
 * print float32 values (the Python trainer: `float(np.float32(x))` before dumping to JSON), e.g. 0.1 is refused and
 * `Math.fround(0.1)` = 0.10000000149011612 is accepted. The `useContext` switch of the trainer (the context-free baseline of IME-002) exists
 * only in the trainer: such a model is never exported and is not loadable.
 *
 * What the loader enforces (the first difference is named in the error): `schema` 1; `featureSchema` 1 or 2 (anything else is refused),
 * `actionTypes` equal the code's and both name lists equal the lists of THE SCHEMA THE MODEL NAMES (a list of the other schema, or of any
 * size other than that schema's, is refused with a message that names both schemas); normalization lengths equal the dimensions and every number is finite and float32-exact (std too); the architecture chain
 * (each layer `in` is the previous `out`, head input = ctxOut + E + candOut, last head layer out 1, `activation` 'relu',
 * typeEmbedding vocab = ACTION_TYPES.length, first contextEncoder in = context length, first candidateEncoder in = candidate
 * numeric length, at least one layer in each encoder and in the head); at most `MAX_IMITATION_WEIGHTS` weights in all tensors
 * (checked from the architecture before any tensor is read); every tensor present with the exact shape and `data.length`, all
 * values finite float32-exact numbers; no unknown tensor. Unknown top-level keys are ignored and are not part of the hash.
 *
 * The result is deep-frozen: objects and arrays are frozen. The `Float32Array` tensors cannot be frozen element-wise (JavaScript
 * refuses to freeze a non-empty typed array), so their containers are frozen and their contents must be treated as read-only.
 * `hash` is `paramsHash` (sha256 of the canonical, key-order independent JSON) of the validated whole model document, so any
 * change of one weight, one name or the provenance changes it.
 */
import { paramsHash } from '../util';
import { ACTION_TYPES, CANDIDATE_FEATURE_NAMES, CONTEXT_FEATURE_NAMES, FEATURE_SCHEMA } from './features';
import { CANDIDATE_FEATURE_NAMES_V2, CONTEXT_FEATURE_NAMES_V2, FEATURE_SCHEMA_V2 } from './featuresV2';

/** The feature schemas a model may name: 1 (`FEATURE_SCHEMA`) and 2 (`FEATURE_SCHEMA_V2`). */
export type FeatureSchemaId = 1 | 2;

/** The name lists of one feature schema. */
export interface FeatureLists {
  readonly schema: FeatureSchemaId;
  readonly contextNames: readonly string[];
  readonly candidateNames: readonly string[];
}

/** The lists of the feature schemas, by schema number. */
export const FEATURE_LISTS: Readonly<Record<FeatureSchemaId, FeatureLists>> = Object.freeze({
  1: Object.freeze({ schema: FEATURE_SCHEMA as 1, contextNames: CONTEXT_FEATURE_NAMES, candidateNames: CANDIDATE_FEATURE_NAMES }),
  2: Object.freeze({ schema: FEATURE_SCHEMA_V2 as 2, contextNames: CONTEXT_FEATURE_NAMES_V2, candidateNames: CANDIDATE_FEATURE_NAMES_V2 }),
});

export const isFeatureSchemaId = (v: unknown): v is FeatureSchemaId => v === 1 || v === 2;

/** The size limit of IMP-005: the total count of all weights, biases and embedding values. */
export const MAX_IMITATION_WEIGHTS = 200000;

/** The standardisation floor: `(x - mean) / max(std, STD_FLOOR)`. */
export const IMITATION_STD_FLOOR = 1e-6;

/** One dense layer: `y = W x + b`, `weight` row-major `[out, in]`. */
export interface DenseLayer {
  readonly in: number;
  readonly out: number;
  readonly weight: Float32Array;
  readonly bias: Float32Array;
}

export interface ImitationProvenance {
  readonly datasetHash: string;
  readonly seedPrefix: string;
  readonly games: number;
  readonly samples: number;
  readonly configHash: string;
  readonly libraries: Readonly<Record<string, unknown>>;
  readonly trainerCommit: string;
  readonly engineCommit: string;
}

export interface Normalization {
  readonly mean: readonly number[];
  readonly std: readonly number[];
}

/** The optional value head (PPO-001): relu layers over the context encoder output, ending in one linear output. `weight` is row-major `[out, in]`. */
export interface ValueHead {
  readonly hidden: readonly number[];
  readonly layers: readonly DenseLayer[];
}

export interface ImitationModel {
  readonly schema: 1;
  readonly featureSchema: FeatureSchemaId;
  readonly actionTypes: readonly string[];
  readonly contextFeatureNames: readonly string[];
  readonly candidateFeatureNames: readonly string[];
  readonly normalization: { readonly context: Normalization; readonly candidate: Normalization };
  readonly contextEncoder: readonly DenseLayer[];
  /** `weight` is row-major `[vocab, dim]`. */
  readonly typeEmbedding: { readonly vocab: number; readonly dim: number; readonly weight: Float32Array };
  readonly candidateEncoder: readonly DenseLayer[];
  readonly head: readonly DenseLayer[];
  /** PPO-001: present only when the document has a `value` section. */
  readonly value?: ValueHead;
  readonly provenance: ImitationProvenance;
  /** Total number of weight values over all tensors. */
  readonly weightCount: number;
  /** `paramsHash` of the canonical JSON of the validated model document. */
  readonly hash: string;
}

type Rec = Record<string, unknown>;
const isRecord = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const fail = (msg: string): never => {
  throw new Error(`imitation model: ${msg}`);
};
const show = (v: unknown): string => (v === undefined ? 'missing' : JSON.stringify(v) ?? String(v));

const sameList = (a: readonly unknown[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * `json[key]` must equal `expected`, the list of the feature schema the model names. A list that is exactly the list of the OTHER schema is
 * refused naming both schemas; any other difference is named at its first index.
 */
function checkNames(json: Rec, key: string, expected: readonly string[], schema?: { named: FeatureSchemaId; other: readonly string[] }): string[] {
  const got = json[key];
  if (!Array.isArray(got)) return fail(`${key} must be an array of names`);
  if (schema !== undefined && !sameList(got, expected) && sameList(got, schema.other)) {
    const otherSchema = schema.named === 1 ? 2 : 1;
    return fail(`${key} is the list of feature schema ${otherSchema} (${got.length} names), but the model's featureSchema names feature schema ${schema.named} (${expected.length} names)`);
  }
  const n = Math.max(got.length, expected.length);
  for (let i = 0; i < n; i++) {
    if (got[i] !== expected[i]) {
      const where = schema === undefined ? '' : ` (the list of feature schema ${schema.named})`;
      return fail(`${key}[${i}] is ${show(got[i])}, expected ${i < expected.length ? show(expected[i]) : 'no entry'}${where}`);
    }
  }
  return got.slice() as string[];
}

/** Throws unless `x` is a finite number that is exactly a float32 (`Math.fround(x) === x`, so no overflow and no rounding). */
function checkFloat32(x: unknown, label: string): void {
  if (typeof x !== 'number' || !Number.isFinite(x)) return fail(`${label} is not a finite number (${show(x)})`);
  const f = Math.fround(x);
  if (!Number.isFinite(f)) return fail(`${label} is ${x}, outside the float32 range`);
  if (f !== x) return fail(`${label} is ${x}, it must be a float32-exact number (Math.fround of it is ${f})`);
}

function numberList(v: unknown, label: string, length: number): number[] {
  if (!Array.isArray(v)) return fail(`${label} must be an array of ${length} numbers`);
  if (v.length !== length) return fail(`${label} has length ${v.length}, expected ${length}`);
  for (let i = 0; i < v.length; i++) {
    checkFloat32(v[i], `${label}[${i}]`);
  }
  return v.slice() as number[];
}

function normalization(json: Rec, which: 'context' | 'candidate', dim: number): Normalization {
  const norm = json['normalization'];
  if (!isRecord(norm)) return fail('normalization must be an object');
  const part = norm[which];
  if (!isRecord(part)) return fail(`normalization.${which} must be an object`);
  return {
    mean: numberList(part['mean'], `normalization.${which}.mean`, dim),
    std: numberList(part['std'], `normalization.${which}.std`, dim),
  };
}

function posInt(v: unknown, label: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) return fail(`${label} must be a positive integer (got ${show(v)})`);
  return v;
}

function layerSpecs(arch: Rec, key: string): { in: number; out: number }[] {
  const raw = arch[key];
  if (!Array.isArray(raw) || raw.length < 1) return fail(`architecture.${key} must be an array of at least one layer`);
  return raw.map((l: unknown, i: number) => {
    if (!isRecord(l)) return fail(`architecture.${key}[${i}] must be an object {in, out}`);
    return { in: posInt(l['in'], `architecture.${key}[${i}].in`), out: posInt(l['out'], `architecture.${key}[${i}].out`) };
  });
}

function checkChain(key: string, layers: { in: number; out: number }[], firstIn: number, firstInWhat: string): void {
  if (layers[0]!.in !== firstIn) fail(`architecture.${key}[0].in is ${layers[0]!.in}, expected ${firstInWhat} ${firstIn}`);
  for (let i = 1; i < layers.length; i++) {
    if (layers[i]!.in !== layers[i - 1]!.out) {
      fail(`architecture.${key}[${i}].in is ${layers[i]!.in}, expected the previous out ${layers[i - 1]!.out}`);
    }
  }
}

/** Reads one tensor: exact shape, exact data length, finite numbers; returns it as float32. */
function readTensor(weights: Rec, name: string, shape: number[], seen: Set<string>): { f32: Float32Array; raw: { shape: number[]; data: number[] } } {
  const t = weights[name];
  if (t === undefined) return fail(`tensor ${name} is missing`);
  seen.add(name);
  if (!isRecord(t)) return fail(`tensor ${name} must be an object {shape, data}`);
  const sh = t['shape'];
  if (!Array.isArray(sh) || sh.length !== shape.length || sh.some((d, i) => d !== shape[i])) {
    return fail(`tensor ${name} has shape ${show(sh)}, expected ${JSON.stringify(shape)}`);
  }
  const length = shape.reduce((a, b) => a * b, 1);
  const data = t['data'];
  if (!Array.isArray(data)) return fail(`tensor ${name} data must be an array`);
  if (data.length !== length) return fail(`tensor ${name} data has length ${data.length}, expected ${length}`);
  const f32 = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const x: unknown = data[i];
    checkFloat32(x, `tensor ${name} data[${i}]`);
    f32[i] = x as number;
  }
  return { f32, raw: { shape: shape.slice(), data: data.slice() as number[] } };
}

/** The raw (JSON) form of a validated value head, as hashed. */
interface RawValue {
  hidden: number[];
  layers: { weights: number[][]; bias: number[] }[];
}

/** The size of the value head from `hidden` alone (for the IMP-005 limit, before any row is read). */
function valueWeightCount(hidden: readonly number[], ctxOut: number): number {
  let n = 0;
  let prev = ctxOut;
  for (const out of [...hidden, 1]) {
    n += out * prev + out;
    prev = out;
  }
  return n;
}

/** `value.hidden`: a list of positive integers (possibly empty). */
function valueHidden(v: Rec): number[] {
  const hidden = v['hidden'];
  if (!Array.isArray(hidden)) return fail(`value.hidden must be an array of positive integers (got ${show(hidden)})`);
  return hidden.map((h: unknown, i: number) => posInt(h, `value.hidden[${i}]`));
}

/**
 * Reads the layers of the value head (PPO-001) against the chain `ctxOut -> hidden[0] -> ... -> 1`: the first difference is named.
 * Returns the float32 layers and the raw copies (for the hash).
 */
function readValueLayers(v: Rec, hidden: readonly number[], ctxOut: number): { layers: DenseLayer[]; raw: RawValue['layers'] } {
  const raw = v['layers'];
  if (!Array.isArray(raw) || raw.length < 1) return fail(`value.layers must be a non-empty array of {weights, bias} (got ${show(raw)})`);
  if (raw.length !== hidden.length + 1) {
    return fail(`value.layers has ${raw.length} layers, expected ${hidden.length + 1} (hidden has ${hidden.length} entries plus the output layer)`);
  }
  const layers: DenseLayer[] = [];
  const rawLayers: RawValue['layers'] = [];
  let prev = ctxOut;
  for (let k = 0; k < raw.length; k++) {
    const last = k === raw.length - 1;
    const out = last ? 1 : hidden[k]!;
    const layer: unknown = raw[k];
    if (!isRecord(layer)) return fail(`value.layers[${k}] must be an object {weights, bias}`);
    const rows = layer['weights'];
    if (!Array.isArray(rows)) return fail(`value.layers[${k}].weights must be an array of ${out} rows`);
    if (rows.length !== out) {
      return fail(`value.layers[${k}].weights has ${rows.length} rows, expected ${out}${last ? ' (the last layer has one output)' : ` (value.hidden[${k}])`}`);
    }
    const inWhat = k === 0 ? 'the context embedding width' : 'the previous layer width';
    const weight = new Float32Array(out * prev);
    const rawRows: number[][] = [];
    for (let j = 0; j < out; j++) {
      const row: unknown = rows[j];
      if (!Array.isArray(row)) return fail(`value.layers[${k}].weights[${j}] must be an array of ${prev} numbers`);
      if (row.length !== prev) return fail(`value.layers[${k}].weights[${j}] has length ${row.length}, expected ${inWhat} ${prev}`);
      for (let i = 0; i < prev; i++) {
        const x: unknown = row[i];
        checkFloat32(x, `value.layers[${k}].weights[${j}][${i}]`);
        weight[j * prev + i] = x as number;
      }
      rawRows.push(row.slice() as number[]);
    }
    const bias = numberList(layer['bias'], `value.layers[${k}].bias`, out);
    layers.push({ in: prev, out, weight, bias: Float32Array.from(bias) });
    rawLayers.push({ weights: rawRows, bias });
    prev = out;
  }
  return { layers, raw: rawLayers };
}

function provenance(json: Rec): ImitationProvenance {
  const p = json['provenance'];
  if (!isRecord(p)) return fail('provenance must be an object');
  for (const k of ['datasetHash', 'seedPrefix', 'configHash', 'trainerCommit', 'engineCommit']) {
    if (typeof p[k] !== 'string') return fail(`provenance.${k} must be a string`);
  }
  for (const k of ['games', 'samples']) {
    if (typeof p[k] !== 'number' || !Number.isFinite(p[k])) return fail(`provenance.${k} must be a finite number`);
  }
  if (!isRecord(p['libraries'])) return fail('provenance.libraries must be an object');
  return {
    datasetHash: p['datasetHash'] as string,
    seedPrefix: p['seedPrefix'] as string,
    games: p['games'] as number,
    samples: p['samples'] as number,
    configHash: p['configHash'] as string,
    libraries: structuredClone(p['libraries']) as Record<string, unknown>,
    trainerCommit: p['trainerCommit'] as string,
    engineCommit: p['engineCommit'] as string,
  };
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !ArrayBuffer.isView(v) && !Object.isFrozen(v)) {
    for (const k of Object.keys(v)) deepFreeze((v as Rec)[k]);
    Object.freeze(v);
  }
  return v;
}

/**
 * Validates a model document (IMP-002, IMP-005; the format is in the header comment) and returns it deep-frozen with its hash.
 * Throws an Error naming the first difference; nothing is returned for an invalid document.
 */
export function loadImitationModel(json: unknown): ImitationModel {
  if (!isRecord(json)) return fail('the model must be a JSON object');
  if (json['schema'] !== 1) return fail(`unknown schema ${show(json['schema'])}, only 1 is supported`);
  const featureSchema = json['featureSchema'];
  if (!isFeatureSchemaId(featureSchema)) {
    return fail(`featureSchema is ${show(featureSchema)}, the code has feature schemas ${FEATURE_SCHEMA} and ${FEATURE_SCHEMA_V2}`);
  }
  const lists = FEATURE_LISTS[featureSchema];
  const otherLists = FEATURE_LISTS[featureSchema === 1 ? 2 : 1];
  const actionTypes = checkNames(json, 'actionTypes', ACTION_TYPES);
  const contextNames = checkNames(json, 'contextFeatureNames', lists.contextNames, { named: featureSchema, other: otherLists.contextNames });
  const candidateNames = checkNames(json, 'candidateFeatureNames', lists.candidateNames, { named: featureSchema, other: otherLists.candidateNames });
  const ctxDim = lists.contextNames.length;
  const candDim = lists.candidateNames.length;

  const normContext = normalization(json, 'context', ctxDim);
  const normCandidate = normalization(json, 'candidate', candDim);

  const arch = json['architecture'];
  if (!isRecord(arch)) return fail('architecture must be an object');
  if (arch['activation'] !== 'relu') return fail(`architecture.activation is ${show(arch['activation'])}, only "relu" is supported`);
  const ctxLayers = layerSpecs(arch, 'contextEncoder');
  const candLayers = layerSpecs(arch, 'candidateEncoder');
  const headLayers = layerSpecs(arch, 'head');
  const emb = arch['typeEmbedding'];
  if (!isRecord(emb)) return fail('architecture.typeEmbedding must be an object {vocab, dim}');
  const vocab = emb['vocab'];
  if (vocab !== ACTION_TYPES.length) {
    return fail(`architecture.typeEmbedding.vocab is ${show(vocab)}, expected ${ACTION_TYPES.length}`);
  }
  const dim = posInt(emb['dim'], 'architecture.typeEmbedding.dim');
  checkChain('contextEncoder', ctxLayers, ctxDim, 'the context length');
  checkChain('candidateEncoder', candLayers, candDim, 'the candidate numeric length');
  const ctxOut = ctxLayers[ctxLayers.length - 1]!.out;
  const candOut = candLayers[candLayers.length - 1]!.out;
  checkChain('head', headLayers, ctxOut + dim + candOut, 'contextEncoder out + embedding dim + candidateEncoder out =');
  const lastHead = headLayers[headLayers.length - 1]!;
  if (lastHead.out !== 1) return fail(`architecture.head last layer out is ${lastHead.out}, expected 1`);

  // IMP-005: the size is known from the architecture, so an oversized model is refused before any tensor is read.
  let weightCount = ACTION_TYPES.length * dim;
  for (const l of [...ctxLayers, ...candLayers, ...headLayers]) weightCount += l.out * l.in + l.out;
  if (weightCount > MAX_IMITATION_WEIGHTS) {
    return fail(`the architecture has ${weightCount} weights, more than the limit of ${MAX_IMITATION_WEIGHTS}`);
  }

  // PPO-001: the optional value head, its size checked from `hidden` before any row is read
  const rawValue = json['value'];
  let valueSpec: { v: Rec; hidden: number[] } | undefined;
  if (rawValue !== undefined) {
    if (!isRecord(rawValue)) return fail(`value must be an object {hidden, layers} (got ${show(rawValue)})`);
    valueSpec = { v: rawValue, hidden: valueHidden(rawValue) };
    weightCount += valueWeightCount(valueSpec.hidden, ctxOut);
    if (weightCount > MAX_IMITATION_WEIGHTS) {
      return fail(`the architecture has ${weightCount} weights, more than the limit of ${MAX_IMITATION_WEIGHTS}`);
    }
  }

  const weights = json['weights'];
  if (!isRecord(weights)) return fail('weights must be an object');
  const seen = new Set<string>();
  const rawWeights: Record<string, { shape: number[]; data: number[] }> = {};
  const dense = (prefix: string, specs: { in: number; out: number }[]): DenseLayer[] =>
    specs.map((s, i) => {
      const w = readTensor(weights, `${prefix}.${i}.weight`, [s.out, s.in], seen);
      const b = readTensor(weights, `${prefix}.${i}.bias`, [s.out], seen);
      rawWeights[`${prefix}.${i}.weight`] = w.raw;
      rawWeights[`${prefix}.${i}.bias`] = b.raw;
      return { in: s.in, out: s.out, weight: w.f32, bias: b.f32 };
    });
  const contextEncoder = dense('contextEncoder', ctxLayers);
  const emT = readTensor(weights, 'typeEmbedding.weight', [ACTION_TYPES.length, dim], seen);
  rawWeights['typeEmbedding.weight'] = emT.raw;
  const candidateEncoder = dense('candidateEncoder', candLayers);
  const head = dense('head', headLayers);
  for (const name of Object.keys(weights)) {
    if (!seen.has(name)) return fail(`unknown tensor ${name}`);
  }

  let value: ValueHead | undefined;
  let rawValueDoc: RawValue | undefined;
  if (valueSpec !== undefined) {
    const read = readValueLayers(valueSpec.v, valueSpec.hidden, ctxOut);
    value = { hidden: valueSpec.hidden.slice(), layers: read.layers };
    rawValueDoc = { hidden: valueSpec.hidden.slice(), layers: read.raw };
  }

  const prov = provenance(json);
  const doc = {
    schema: 1,
    featureSchema,
    actionTypes,
    contextFeatureNames: contextNames,
    candidateFeatureNames: candidateNames,
    normalization: { context: normContext, candidate: normCandidate },
    architecture: {
      activation: 'relu',
      contextEncoder: ctxLayers,
      typeEmbedding: { vocab: ACTION_TYPES.length, dim },
      candidateEncoder: candLayers,
      head: headLayers,
    },
    weights: rawWeights,
    // only when present: a model without a value head hashes exactly as before PPO-001
    ...(rawValueDoc === undefined ? {} : { value: rawValueDoc }),
    provenance: prov,
  };
  const hash = paramsHash(doc);

  return deepFreeze({
    schema: 1 as const,
    featureSchema,
    actionTypes,
    contextFeatureNames: contextNames,
    candidateFeatureNames: candidateNames,
    normalization: { context: normContext, candidate: normCandidate },
    contextEncoder,
    typeEmbedding: { vocab: ACTION_TYPES.length, dim, weight: emT.f32 },
    candidateEncoder,
    head,
    ...(value === undefined ? {} : { value }),
    provenance: prov,
    weightCount,
    hash,
  });
}
