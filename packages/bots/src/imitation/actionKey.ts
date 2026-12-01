/**
 * The action key and the decision sample of the imitation experiment (R5: IMD-001). Pure: no random numbers, no clock,
 * nothing kept between calls, the state, the view and the actions are never mutated.
 */
import { canonicalJson } from '@asl/engine';
import type { Action, Engine, GameState, SideId } from '@asl/engine';
import { redactState } from '@asl/rules';

/**
 * The key of an action: the engine's `canonicalJson` (object keys sorted at every depth) of the action WITHOUT its `decisionId`
 * and `side`, so the same logical action has the same key in every position and every replay. Arrays keep their order: the same
 * units listed in another order are another action (the rules generate them in one fixed order).
 */
export function actionKey(action: Action): string {
  const { decisionId: _decisionId, side: _side, ...rest } = action;
  return canonicalJson(rest);
}

/** What the extractor and the bot read of one decision (IMD-001). */
export interface DecisionSample {
  /** `redactState(engine, state, side)`: what `side` may see. */
  view: GameState;
  /** `engine.legalActions(state, side)` of the TRUE state: it may name pieces the view hides. */
  legal: Action[];
  /** `actionKey` of every action of `legal`, in its order. */
  keys: string[];
  /**
   * The indices (ascending) of every action of `legal` whose key equals the key of another action of the list; empty when all keys
   * differ. A non-empty list is a collision: the extractor excludes the sample and counts it, it never merges the actions.
   */
  collisions: number[];
}

/** The decision sample of `side` in `state` (`state` is the true state, not a view). */
export function decisionSample(engine: Engine, state: GameState, side: SideId): DecisionSample {
  const legal = engine.legalActions(state, side);
  const keys = legal.map(actionKey);
  const count = new Map<string, number>();
  for (const k of keys) count.set(k, (count.get(k) ?? 0) + 1);
  const collisions: number[] = [];
  keys.forEach((k, i) => {
    if (count.get(k)! > 1) collisions.push(i);
  });
  return { view: redactState(engine, state, side), legal, keys, collisions };
}
