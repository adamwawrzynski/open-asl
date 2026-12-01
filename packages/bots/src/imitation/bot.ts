/**
 * `imit` (IMP-004): the behaviour-cloned student of the imitation experiment. In a `SEARCH_SCENARIO` it answers every decision from
 * the learned candidate scorer; in every other scenario it plays plain Heuristic 2 with `base` and counts each decision as a fall-back
 * (the same rule as the R3 search bots, SRC-001). It never searches: `searches`, `rollouts` and `presetCounts` stay 0 / empty, and the
 * statistics are the `SearchStats` of the search bots, so the arena fills the same record columns.
 *
 * A decision in a search scenario:
 *  1. Exactly one legal action: that action is returned at once. Nothing is featurised or scored, no random draw is consumed and no
 *     clock is read.
 *  2. Otherwise the context vector (`contextFeatures` of the bot's own view, for the bot's seat) and one `candidateFeatures` per
 *     element of `req.legal` are computed with the engine of the session's `BotInit` (the schema 2 pair, `contextFeaturesV2` and
 *     `candidateFeaturesV2`, for a model whose `featureSchema` is 2, IMF-002), and `scoreCandidates` gives one logit per
 *     legal action.
 *  3. Temperature 0 (default): greedy. The highest logit is chosen; among equal highest logits the LOWEST index of `req.legal`.
 *     No random draw is consumed.
 *  4. Temperature T > 0: sampling from softmax(logits / T) with `req.rand`, ONE uniform draw `u` in [0, 1) per sampled decision
 *     (a forced decision draws nothing). With `m` the largest logit, `w_i = exp((logit_i - m) / T)` and `total = sum w_i`, the answer
 *     is the first index `i` (in `req.legal` order) whose running sum `w_0 + .. + w_i` is greater than `u * total`; if rounding
 *     leaves no such index, the last one. So the draw is read as a point of the cumulative distribution in list order.
 *
 * Errors. A throw inside featurising or scoring, a logit list of the wrong length and a non-finite logit are not fatal: the
 * decision is plain Heuristic 2's with `base` (never a random action), `swallowedErrors` goes up and the message is kept in `lastError`.
 * Since Heuristic 2 plays these decisions, a failure inside a search scenario counts against the student (D8), not as a fall-back.
 * `wallMs` is the time (ms, from `runtime.now`) spent featurising and scoring, a failed attempt included; it decides nothing.
 */
import type { Action } from '@asl/engine';
import type { BotChoose, BotInit, BotRuntime } from '../types';
import { isRecord, paramsHash } from '../util';
import { DEFAULT_PARAMS2, mergeParams2 } from '../heuristic2/params';
import type { Heuristic2Params } from '../heuristic2/params';
import { createHeuristic2Policy } from '../heuristic2/policy';
import { isSearchScenario } from '../search/scenarios';
import { copySearchStats, newSearchStats } from '../search/stats';
import type { SearchSession } from '../search/stats';
import { candidateFeatures, contextFeatures } from './features';
import { candidateFeaturesV2, contextFeaturesV2 } from './featuresV2';
import { scoreCandidates } from './forward';
import { isFeatureSchemaId } from './model';
import type { ImitationModel } from './model';

export interface ImitationConfig {
  /** The model returned by `loadImitationModel`; a path or a hash is resolved by the host. */
  model: ImitationModel;
  /** 0 (default): greedy. Above 0: sampling from softmax(logits / temperature) with `req.rand`. A finite number >= 0. */
  temperature?: number;
  /** Heuristic 2 parameter overrides of the fall-back play (outside the search scenarios and after a failure). */
  base?: Partial<Heuristic2Params>;
}

/** Hooks of the bot that are not part of its configuration (they are not in `describe()` or its hash). */
export interface ImitationRuntime {
  /** The clock of `wallMs` (ms); default `performance.now`. It decides nothing. */
  now?: () => number;
  /** The scorer; default `scoreCandidates`. Injectable for tests (spies, failures). */
  score?: typeof scoreCandidates;
}

/** `imit`: a bot whose sessions report their statistics. */
export interface ImitationBot extends BotRuntime {
  start(init: BotInit): Promise<SearchSession>;
}

const bad = (message: string): RangeError => new RangeError(`imit: ${message}`);

/** Checks `over` key by key against the Heuristic 2 parameter vector (as the R3 bots do); nothing is dropped silently. */
function validateBase(over: unknown): Partial<Heuristic2Params> {
  if (!isRecord(over)) throw bad('base must be an object of Heuristic 2 parameters');
  const problems: string[] = [];
  for (const [key, value] of Object.entries(over)) {
    if (!Object.hasOwn(DEFAULT_PARAMS2, key)) {
      problems.push(`unknown parameter "${key}"`);
      continue;
    }
    const expected = typeof (DEFAULT_PARAMS2 as unknown as Record<string, unknown>)[key];
    if (typeof value !== expected) problems.push(`"${key}" must be a ${expected}, got ${typeof value}`);
    else if (typeof value === 'number' && !Number.isFinite(value)) problems.push(`"${key}" must be a finite number, got ${value}`);
  }
  if (problems.length > 0) throw bad(`base: ${problems.join('; ')}`);
  return over as Partial<Heuristic2Params>;
}

/** `model` must be one that `loadImitationModel` returned: deep-frozen, schema 1, a hash and the tensors of a loaded model. Anything else is a construction error. */
function validateModel(model: unknown): ImitationModel {
  const m = model as Partial<Record<keyof ImitationModel, unknown>> | null;
  const ok =
    typeof m === 'object' &&
    m !== null &&
    Object.isFrozen(m) &&
    m.schema === 1 &&
    typeof m.hash === 'string' &&
    isFeatureSchemaId(m.featureSchema) &&
    Array.isArray(m.contextEncoder) &&
    Array.isArray(m.candidateEncoder) &&
    Array.isArray(m.head);
  if (!ok) throw bad('model must be a model returned by loadImitationModel (a frozen object with a hash and a feature schema of 1 or 2); a path or a document is resolved by the host');
  return model as ImitationModel;
}

/** The index sampled from softmax(`logits` / `temperature`) by the uniform draw `u` (see the header: the rule of IMP-004). */
function sampleIndex(logits: readonly number[], temperature: number, u: number): number {
  let max = -Infinity;
  for (const l of logits) if (l > max) max = l;
  const weights = logits.map((l) => Math.exp((l - max) / temperature));
  const point = u * weights.reduce((s, w) => s + w, 0);
  let run = 0;
  for (let i = 0; i < weights.length; i++) {
    run += weights[i]!;
    if (point < run) return i;
  }
  return weights.length - 1;
}

/** The index of the highest logit, the lowest index among equals. */
function argmax(logits: readonly number[]): number {
  let best = 0;
  for (let i = 1; i < logits.length; i++) if (logits[i]! > logits[best]!) best = i;
  return best;
}

const KEYS: readonly string[] = ['model', 'temperature', 'base'];

export function makeImitationBot(config: ImitationConfig, runtime: ImitationRuntime = {}): ImitationBot {
  if (typeof config !== 'object' || config === null) throw bad('the configuration must be an object');
  const unknown = Object.keys(config).filter((k) => !KEYS.includes(k));
  if (unknown.length > 0) throw bad(`unknown configuration key(s) ${unknown.map((k) => `"${k}"`).join(', ')} (known: ${KEYS.join(', ')})`);
  const model = validateModel(config.model);
  const temperature = config.temperature === undefined ? 0 : config.temperature;
  if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0) {
    throw bad(`temperature must be a finite number >= 0, got ${String(temperature)}`);
  }
  const base = { ...validateBase(config.base === undefined ? {} : config.base) };
  const baseParams = mergeParams2(base);
  const now = runtime.now ?? ((): number => performance.now());
  const score = runtime.score ?? scoreCandidates;
  const description = {
    model: { hash: model.hash, featureSchema: model.featureSchema },
    temperature,
    base: { ...baseParams },
    fallback: 'Heuristic 2 with base, outside the 14 search scenarios and after a failure of the scorer',
  };
  const hash = paramsHash(description);
  // IMF-002: the bot featurises with the schema of the model it holds, so a schema 1 model plays exactly as before.
  const features = model.featureSchema === 2 ? { context: contextFeaturesV2, candidate: candidateFeaturesV2 } : { context: contextFeatures, candidate: candidateFeatures };

  return {
    id: 'imit',
    name: 'Imitation (behaviour cloning)',
    version: '0.1-wip',
    describe: () => ({ params: structuredClone(description), paramsHash: hash }),
    supports: () => true,
    start: async (init: BotInit): Promise<SearchSession> => {
      const stats = newSearchStats();
      const inScope = isSearchScenario(init.scenario.id);
      const policy = createHeuristic2Policy(init, baseParams);

      /** The logits of `req.legal`; throws on a failure of featurising or scoring and on a bad result. */
      function logitsOf(req: BotChoose): number[] {
        const context = features.context(req.view, init.side, init.engine);
        const candidates = req.legal.map((a) => features.candidate(req.view, a, init.side, init.engine));
        const logits = score(context, candidates, model);
        if (!Array.isArray(logits) || logits.length !== req.legal.length) {
          throw new Error(`the scorer returned ${Array.isArray(logits) ? logits.length : typeof logits} logits for ${req.legal.length} legal actions`);
        }
        for (let i = 0; i < logits.length; i++) {
          if (typeof logits[i] !== 'number' || !Number.isFinite(logits[i])) throw new Error(`non-finite logit ${String(logits[i])} for legal action ${i}`);
        }
        return logits;
      }

      return {
        choose: async (req: BotChoose): Promise<Action> => {
          stats.decisions++;
          if (!inScope) {
            stats.fallbacks++;
            return policy(req);
          }
          if (req.legal.length === 1) return req.legal[0]!;
          const t0 = now();
          try {
            const logits = logitsOf(req);
            return req.legal[temperature === 0 ? argmax(logits) : sampleIndex(logits, temperature, req.rand())]!;
          } catch (error) {
            stats.swallowedErrors++;
            stats.lastError = error instanceof Error ? error.message : String(error);
          } finally {
            stats.wallMs += now() - t0;
          }
          return policy(req);
        },
        dispose: () => {},
        stats: () => copySearchStats(stats),
      };
    },
  };
}
