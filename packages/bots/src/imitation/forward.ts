/**
 * The forward pass of the imitation model (IMP-003, D4): plain TypeScript, no dependency, pure. The format and the formulas are
 * in the header comment of `model.ts`. The context is encoded ONCE per call; the contribution of the context encoding to the
 * first head layer (bias included) is computed once as well, because the head input is `[ctx, embedding, candidateEncoding]`
 * and the context part is the same for every candidate. Scratch buffers are allocated once per call and reused by all
 * candidates. Weights are float32 in the model and accumulate in float64 here; the summation order is fixed (bias, then the
 * context, embedding and candidate parts, inputs in index order), so the logit of a candidate does not depend on the other
 * candidates or on their order.
 *
 * PPO-001: `forwardPolicyValue` returns `{ logits, value }`. The logits are those of `scoreCandidates` (it is the same computation: the
 * context encoder runs once and its output feeds both the policy head and, when the model has a `value` section, the value head);
 * `value` is `null` for a model without one. `scoreCandidates` is `forwardPolicyValue(..).logits` without the value head work.
 */
import { IMITATION_STD_FLOOR, type DenseLayer, type ImitationModel } from './model';

/** One candidate: the index of its action type in `ACTION_TYPES` and its numeric feature vector (`CANDIDATE_FEATURE_NAMES` order). */
export interface ScoredCandidate {
  readonly typeIndex: number;
  readonly numeric: ArrayLike<number>;
}

/** `out = relu(W in + b)` for the first `layer.out` entries of `out`; `in` is read for `layer.in` entries. */
function denseRelu(layer: DenseLayer, input: Float64Array, out: Float64Array): void {
  const { weight, bias } = layer;
  const nIn = layer.in;
  for (let j = 0, row = 0; j < layer.out; j++, row += nIn) {
    let s = bias[j]!;
    for (let i = 0; i < nIn; i++) s += weight[row + i]! * input[i]!;
    out[j] = s > 0 ? s : 0;
  }
}

/** Runs the relu layers `layers` from `input`, ping-ponging between `a` and `b`; returns the buffer that holds the result. */
function runMlp(layers: readonly DenseLayer[], input: Float64Array, a: Float64Array, b: Float64Array): Float64Array {
  let src = input;
  let dst = a;
  for (const layer of layers) {
    denseRelu(layer, src, dst);
    src = dst;
    dst = dst === a ? b : a;
  }
  return src;
}

/** The result of the combined forward pass: one logit per candidate and the state value (`null` for a model without a value head). */
export interface PolicyValueResult {
  readonly logits: number[];
  readonly value: number | null;
}

/** The value of the context encoding `ctxEnc` under the value head: relu on every layer but the last, which is linear with one output. */
function evaluateValue(layers: readonly DenseLayer[], ctxEnc: Float64Array, a: Float64Array, b: Float64Array): number {
  let src = ctxEnc;
  let dst = a;
  for (let l = 0; l < layers.length; l++) {
    const layer = layers[l]!;
    const last = l === layers.length - 1;
    const { weight, bias } = layer;
    for (let j = 0, row = 0; j < layer.out; j++, row += layer.in) {
      let s = bias[j]!;
      for (let i = 0; i < layer.in; i++) s += weight[row + i]! * src[i]!;
      dst[j] = last || s > 0 ? s : 0;
    }
    src = dst;
    dst = dst === a ? b : a;
  }
  return src[0]!;
}

/**
 * The logits of `candidates` in the context `contextVector`, in candidate order. Throws on a wrong context or numeric length and
 * on a type index that is not an integer in `[0, vocab)`. The value head is not evaluated.
 */
export function scoreCandidates(contextVector: ArrayLike<number>, candidates: readonly ScoredCandidate[], model: ImitationModel): number[] {
  return run(contextVector, candidates, model, false).logits;
}

/**
 * PPO-001: the logits of `scoreCandidates` (unchanged, bit for bit) and the value of the context under the model's value head (`null` for
 * a model without one). The context is encoded once for both. The value does not depend on the candidates (it is also returned with none).
 */
export function forwardPolicyValue(contextVector: ArrayLike<number>, candidates: readonly ScoredCandidate[], model: ImitationModel): PolicyValueResult {
  return run(contextVector, candidates, model, true);
}

function run(contextVector: ArrayLike<number>, candidates: readonly ScoredCandidate[], model: ImitationModel, withValue: boolean): PolicyValueResult {
  const ctxDim = model.contextEncoder[0]!.in;
  const candDim = model.candidateEncoder[0]!.in;
  if (contextVector.length !== ctxDim) {
    throw new Error(`scoreCandidates: the context vector has length ${contextVector.length}, expected ${ctxDim}`);
  }
  const vocab = model.typeEmbedding.vocab;
  for (let c = 0; c < candidates.length; c++) {
    const cand = candidates[c]!;
    if (!Number.isInteger(cand.typeIndex) || cand.typeIndex < 0 || cand.typeIndex >= vocab) {
      throw new Error(`scoreCandidates: candidate ${c} has typeIndex ${cand.typeIndex}, expected an integer in [0, ${vocab})`);
    }
    if (cand.numeric.length !== candDim) {
      throw new Error(`scoreCandidates: candidate ${c} numeric vector has length ${cand.numeric.length}, expected ${candDim}`);
    }
  }
  const logits: number[] = new Array<number>(candidates.length);
  const valueLayers = withValue ? model.value?.layers : undefined;
  if (candidates.length === 0 && valueLayers === undefined) return { logits, value: null };

  const dim = model.typeEmbedding.dim;
  const emb = model.typeEmbedding.weight;
  const ctxLayers = model.contextEncoder;
  const candLayers = model.candidateEncoder;
  const head = model.head;
  let width = Math.max(ctxDim, candDim);
  for (const l of [...ctxLayers, ...candLayers, ...head, ...(valueLayers ?? [])]) width = Math.max(width, l.out);

  const bufA = new Float64Array(width);
  const bufB = new Float64Array(width);
  const normIn = new Float64Array(Math.max(ctxDim, candDim));
  const headA = new Float64Array(width);
  const headB = new Float64Array(width);

  // the context, encoded once
  const nc = model.normalization.context;
  for (let i = 0; i < ctxDim; i++) normIn[i] = (contextVector[i]! - nc.mean[i]!) / Math.max(nc.std[i]!, IMITATION_STD_FLOOR);
  const ctxEnc = runMlp(ctxLayers, normIn, bufA, bufB);
  const ctxOut = ctxLayers[ctxLayers.length - 1]!.out;

  // PPO-001: the value head reads the context encoding (bufA/bufB are reused by the candidates below, so it runs first, on its own buffers)
  const value = valueLayers === undefined ? null : evaluateValue(valueLayers, ctxEnc, headA, headB);
  if (candidates.length === 0) return { logits, value };

  // the context part (and the bias) of the first head layer, the same for every candidate
  const h0 = head[0]!;
  const ctxPart = new Float64Array(h0.out);
  for (let j = 0; j < h0.out; j++) {
    let s = h0.bias[j]!;
    const row = j * h0.in;
    for (let i = 0; i < ctxOut; i++) s += h0.weight[row + i]! * ctxEnc[i]!;
    ctxPart[j] = s;
  }
  const candOut = candLayers[candLayers.length - 1]!.out;
  const ncand = model.normalization.candidate;
  // the context encoding lives in bufA/bufB: it is no longer needed, so they are reused for the candidates
  for (let c = 0; c < candidates.length; c++) {
    const cand = candidates[c]!;
    for (let i = 0; i < candDim; i++) normIn[i] = (cand.numeric[i]! - ncand.mean[i]!) / Math.max(ncand.std[i]!, IMITATION_STD_FLOOR);
    const enc = runMlp(candLayers, normIn, bufA, bufB);
    const embBase = cand.typeIndex * dim;
    // first head layer: ctxPart + embedding part + candidate-encoding part, then relu (or linear when it is also the last)
    for (let j = 0; j < h0.out; j++) {
      let s = ctxPart[j]!;
      const row = j * h0.in + ctxOut;
      for (let i = 0; i < dim; i++) s += h0.weight[row + i]! * emb[embBase + i]!;
      const row2 = row + dim;
      for (let i = 0; i < candOut; i++) s += h0.weight[row2 + i]! * enc[i]!;
      headA[j] = head.length === 1 || s > 0 ? s : 0;
    }
    let src = headA;
    let dst = headB;
    for (let l = 1; l < head.length; l++) {
      const layer = head[l]!;
      const last = l === head.length - 1;
      for (let j = 0, row = 0; j < layer.out; j++, row += layer.in) {
        let s = layer.bias[j]!;
        for (let i = 0; i < layer.in; i++) s += layer.weight[row + i]! * src[i]!;
        dst[j] = last || s > 0 ? s : 0;
      }
      const t = src;
      src = dst;
      dst = t;
    }
    logits[c] = src[0]!;
  }
  return { logits, value };
}
