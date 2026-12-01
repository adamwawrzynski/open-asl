/**
 * A delivered PPO bot (R6, PPO-008): a policy-value model of one (scenario, side) cell, registered as a model-bound bot.
 *
 * `makePpoBot` wraps `makeImitationBot` (the greedy imit play of the policy head, the value head is ignored: nothing is scored twice or
 * duplicated here) and restricts the bot to its cell: `supports(scenario, side)` is true for exactly `scenarioId` and `side`, so the other
 * side of the scenario and every other scenario are never given to it. `describe()` carries the cell, the feature schema and the model
 * hash, so a changed model or cell is a different parameter hash.
 *
 * How a delivered model is embedded (a comment only: this module ships no model and the registry holds no PPO entry). Only a cell whose
 * acceptance PA1 passed is ever delivered (PPO-008). Then, by the controller:
 *   1. the exported model JSON is committed as `packages/bots/src/imitation/models/<id>.json`;
 *   2. a typed loader module imports it (`import json from './models/<id>.json'`) and returns `ppoModelFromJson(JSON.stringify(json))`
 *      (or `loadImitationModel(json)`), so the model is validated and hashed once at load time;
 *   3. `registry.ts` gets `BOTS[id] = makePpoBot({ id, name, model, scenarioId, side })`, before `heuristic2-v20`, with a registry identity
 *      test that lists the new id and its hash and shows every existing entry unchanged.
 * A model that failed PA1 is archived with its report and nothing is registered.
 */
import type { SideId } from '@asl/engine';
import type { ScenarioDef } from '@asl/rules';
import type { BotDescription, BotRuntime } from '../types';
import { paramsHash } from '../util';
import { makeImitationBot } from './bot';
import { loadImitationModel } from './model';
import type { ImitationModel } from './model';

/** The ids a bot may carry: the pattern a bot list entry is checked against (`manifest.ts`). */
const ID_PATTERN = /^[a-z0-9._-]{1,40}$/;

export interface PpoBotConfig {
  /** The bot id the registry and a match store; `^[a-z0-9._-]{1,40}$`. */
  id: string;
  /** The picker-friendly name. */
  name: string;
  /** The model returned by `loadImitationModel` / `ppoModelFromJson`: feature schema 2, optionally with a value head (ignored in play). */
  model: ImitationModel;
  /** The scenario the policy was trained for. */
  scenarioId: string;
  /** The side of that scenario the policy was trained for. */
  side: SideId;
}

const bad = (message: string): RangeError => new RangeError(`ppo: ${message}`);

/** The model of a trained policy-value document (the JSON text the RL repo exports), validated and hashed by `loadImitationModel`; throws on bad JSON or an invalid model. */
export function ppoModelFromJson(text: string): ImitationModel {
  return loadImitationModel(JSON.parse(text));
}

export function makePpoBot(config: PpoBotConfig): BotRuntime {
  if (typeof config !== 'object' || config === null) throw bad('the configuration must be an object');
  const { id, name, model, scenarioId, side } = config;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw bad(`bad id ${JSON.stringify(id)} (use ${ID_PATTERN.source})`);
  if (typeof name !== 'string' || name === '') throw bad('name must be a non-empty string');
  if (typeof scenarioId !== 'string' || scenarioId === '') throw bad('scenarioId must be a non-empty string');
  if (typeof side !== 'string' || side === '') throw bad('side must be a non-empty string');
  // the model checks (frozen, loader-made) are those of the imitation bot; the feature schema is the one PPO trains with
  const inner = makeImitationBot({ model });
  if (model.featureSchema !== 2) throw bad(`the model has feature schema ${model.featureSchema}, a PPO policy is trained on feature schema 2`);

  const params = {
    scenarioId,
    side,
    featureSchema: model.featureSchema,
    model: { hash: model.hash, featureSchema: model.featureSchema },
    play: inner.describe().params,
  };
  const hash = paramsHash(params);

  return {
    id,
    name,
    version: inner.version,
    describe: (): BotDescription => ({ params: structuredClone(params), paramsHash: hash }),
    supports: (scenario: ScenarioDef, s: SideId): boolean => scenario.id === scenarioId && s === side,
    start: (init) => inner.start(init),
  };
}
