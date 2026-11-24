/**
 * The learned state value of the search bots (R4: VAL-001, VAL-002, VAL-003). A logistic regression over a fixed feature
 * vector gives the probability that the scenario attacker (a fixed seat, see `scenarioAttacker`) wins; the value is `2p - 1` for the
 * attacker and `1 - 2p` for the defender. Pure: no random numbers, no clock, no state kept between calls, the view and the
 * model are never mutated.
 */
import { otherSide, squadEquivalentsLost, statics } from '@asl/rules';
import type { ScenarioDef } from '@asl/rules';
import type { Engine, GameState, SideId } from '@asl/engine';
import { paramsHash, isRecord } from '../util';
import { evaluationTerms, initialSquadEquivalents, sideQuantities, terminalValue } from './eval';
import type { SideQuantities } from './eval';
import { SEARCH_SCENARIOS } from './scenarios';

/** The names of the features, in the order of the vector: 11 numeric ones, then the one-hot group of the 14 search scenarios. */
export const VALUE_FEATURE_NAMES: readonly string[] = Object.freeze([
  'P', 'M', 'A', 'pAtt', 'lAtt', 'aAtt', 'pDef', 'lDef', 'aDef', 'turnFrac', 'seShareAtt',
  ...SEARCH_SCENARIOS.map((id) => 'scn:' + id),
]);

const NO_QUANTITIES: SideQuantities = { p: 0, l: 0, a: 0 };

/**
 * The fixed attacker of a scenario: the side of its first victory condition that names a side, else the first side to move
 * (`firstSide`). It is the seat the R3 gate and the trainer label rows with, and it does not change from Player Turn to
 * Player Turn (unlike `view.attacker`, the mover).
 */
export function scenarioAttacker(scenario: Pick<ScenarioDef, 'victory' | 'firstSide'>): SideId {
  for (const v of scenario.victory) {
    if ('side' in v && typeof v.side === 'string') return v.side;
  }
  return scenario.firstSide;
}

/** The attacker of a view: the scenario attacker; `side` only when that seat is not among the view's sides. */
function attackerOf(view: GameState, scenario: Pick<ScenarioDef, 'victory' | 'firstSide'>, side: SideId): SideId {
  const a = scenarioAttacker(scenario);
  return view.sides.includes(a) ? a : side;
}

/**
 * The feature vector of `view` from the point of view of the scenario attacker (`scenarioAttacker`, fixed for the whole game
 * and not the mover `view.attacker`), whatever `side` is: `side` only stands in for it when that seat is not in the view.
 * The order is `VALUE_FEATURE_NAMES`.
 */
export function valueFeatures(view: GameState, side: SideId, engine: Engine): number[] {
  const env = engine.env(view);
  const { scenario } = statics(env);
  const attacker = attackerOf(view, scenario, side);
  const defender = otherSide(view, attacker);

  const { P, M, A } = evaluationTerms(view, attacker, engine);
  const att = sideQuantities(view, attacker, engine);
  const def = defender === undefined ? NO_QUANTITIES : sideQuantities(view, defender, engine);

  const turnFrac = scenario.turns > 0 ? Math.min(1, Math.max(0, view.turn / scenario.turns)) : 0;

  // Never below 0 (losses beyond the initial force, as `sideQuantities` clips `l` to 1).
  const remaining = (s: SideId): number => Math.max(0, initialSquadEquivalents(env, s) - squadEquivalentsLost(env, s));
  const remAtt = remaining(attacker);
  const remDef = defender === undefined ? 0 : remaining(defender);
  const seShareAtt = remAtt + remDef === 0 ? 0.5 : remAtt / (remAtt + remDef);

  return [
    P, M, A, att.p, att.l, att.a, def.p, def.l, def.a, turnFrac, seShareAtt,
    ...SEARCH_SCENARIOS.map((id) => (scenario.id === id ? 1 : 0)),
  ];
}

/** Where a model came from (VAL-003). */
export interface ValueModelProvenance {
  dataHash: string;
  seedPrefix: string;
  games: number;
  rows: number;
  lambda: number;
  trainerCommit: string;
  enginePin: string;
}

/** A loaded model: the document of VAL-003, frozen, with its hash. */
export interface ValueModel {
  readonly schema: 1;
  readonly featureNames: readonly string[];
  /** Standardisation: `(x - mean) / scale` per feature; a scale is finite and never 0. */
  readonly mean: readonly number[];
  readonly scale: readonly number[];
  readonly weights: readonly number[];
  readonly bias: number;
  readonly provenance: Readonly<ValueModelProvenance>;
  /** `paramsHash` of the canonical JSON of the document (keys sorted, so key order never changes it). */
  readonly hash: string;
}

const PROVENANCE_STRINGS = ['dataHash', 'seedPrefix', 'trainerCommit', 'enginePin'] as const;
const PROVENANCE_NUMBERS = ['games', 'rows', 'lambda'] as const;

function numberArray(doc: Record<string, unknown>, key: 'mean' | 'scale' | 'weights'): number[] {
  const v = doc[key];
  const n = VALUE_FEATURE_NAMES.length;
  if (!Array.isArray(v)) throw new Error(`value model: ${key} must be an array of ${n} numbers`);
  if (v.length !== n) throw new Error(`value model: ${key} has ${v.length} entries, expected ${n}`);
  v.forEach((x, i) => {
    if (typeof x !== 'number' || !Number.isFinite(x)) throw new Error(`value model: ${key}[${i}] is not a finite number`);
    if (key === 'scale' && x === 0) throw new Error(`value model: scale[${i}] is 0 (the trainer stores a scale of 0 as 1)`);
  });
  return [...(v as number[])];
}

/**
 * Validates a model document (VAL-003) and returns it frozen, with its hash. Throws a descriptive error when the schema is
 * not 1, the feature names differ from `VALUE_FEATURE_NAMES` in content or order (the first differing feature is named), an
 * array has the wrong length, a number is not finite (or a scale is 0) or the provenance lacks a key or has a wrong type.
 */
export function loadValueModel(json: unknown): ValueModel {
  if (!isRecord(json)) throw new Error('value model: the model must be a JSON object');
  if (json['schema'] !== 1) throw new Error(`value model: unknown schema ${JSON.stringify(json['schema'])}, only 1 is supported`);

  const names = json['featureNames'];
  if (!Array.isArray(names)) throw new Error('value model: featureNames must be an array of names');
  const n = Math.max(names.length, VALUE_FEATURE_NAMES.length);
  for (let i = 0; i < n; i++) {
    if (names[i] !== VALUE_FEATURE_NAMES[i]) {
      throw new Error(
        `value model: feature ${i} is ${names[i] === undefined ? 'missing' : `'${String(names[i])}'`}, expected ${VALUE_FEATURE_NAMES[i] === undefined ? 'no feature' : `'${VALUE_FEATURE_NAMES[i]}'`}`,
      );
    }
  }

  const mean = numberArray(json, 'mean');
  const scale = numberArray(json, 'scale');
  const weights = numberArray(json, 'weights');
  const bias = json['bias'];
  if (typeof bias !== 'number' || !Number.isFinite(bias)) throw new Error('value model: bias is not a finite number');

  const prov = json['provenance'];
  if (!isRecord(prov)) throw new Error('value model: provenance must be an object');
  for (const k of PROVENANCE_STRINGS) {
    if (typeof prov[k] !== 'string') throw new Error(`value model: provenance.${k} must be a string`);
  }
  for (const k of PROVENANCE_NUMBERS) {
    const v = prov[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`value model: provenance.${k} must be a finite number`);
  }
  const provenance: ValueModelProvenance = {
    dataHash: prov['dataHash'] as string,
    seedPrefix: prov['seedPrefix'] as string,
    games: prov['games'] as number,
    rows: prov['rows'] as number,
    lambda: prov['lambda'] as number,
    trainerCommit: prov['trainerCommit'] as string,
    enginePin: prov['enginePin'] as string,
  };

  const doc = { schema: 1 as const, featureNames: [...VALUE_FEATURE_NAMES], mean, scale, weights, bias, provenance };
  const hash = paramsHash(doc);
  return Object.freeze({
    schema: 1 as const,
    featureNames: Object.freeze(doc.featureNames),
    mean: Object.freeze(mean),
    scale: Object.freeze(scale),
    weights: Object.freeze(weights),
    bias,
    provenance: Object.freeze(provenance),
    hash,
  });
}

/** The logistic function without overflow: exact 0 and 1 at the extremes, never NaN for a non-NaN `z`. */
function sigmoid(z: number): number {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}

/** The probability in [0, 1] that the attacker wins, given the feature vector (`VALUE_FEATURE_NAMES` order) and a model. */
export function predictAttackerWin(features: readonly number[], model: ValueModel): number {
  const n = model.weights.length;
  if (features.length !== n) throw new Error(`value model: ${features.length} features given, expected ${n}`);
  let z = model.bias;
  for (let i = 0; i < n; i++) z += (model.weights[i]! * (features[i]! - model.mean[i]!)) / model.scale[i]!;
  if (Number.isNaN(z)) throw new Error('value model: the logit is NaN');
  return sigmoid(z);
}

/**
 * Value of `view` for `side` in [-1, 1] (VAL-002): a finished game as in `evaluate` (+1 won, -1 lost, 0 a draw); otherwise,
 * with `p` the model's probability that the scenario attacker wins, `2p - 1` for the attacker and `1 - 2p` for the defender. The
 * value is computed once for the attacker and negated for the defender, so antisymmetry is exact.
 */
export function evaluateLearned(view: GameState, side: SideId, engine: Engine, model: ValueModel): number {
  const done = terminalValue(view, side);
  if (done !== null) return done;
  const attacker = attackerOf(view, statics(engine.env(view)).scenario, side);
  const v = 2 * predictAttackerWin(valueFeatures(view, side, engine), model) - 1;
  const out = side === attacker ? v : -v;
  return out === 0 ? 0 : out; // never -0
}
