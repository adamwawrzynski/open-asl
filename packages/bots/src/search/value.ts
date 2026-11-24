/**
 * The learned state value of the search bots (R4: VAL-001, VAL-002, VAL-003). A logistic regression over a fixed feature
 * vector gives the probability that the attacker (the seat whose Player Turn it is) wins; the value is `2p - 1` for the
 * attacker and `1 - 2p` for the defender. Pure: no random numbers, no clock, no state kept between calls, the view and the
 * model are never mutated.
 */
import { otherSide, squadEquivalentsLost, statics } from '@asl/rules';
import type { Engine, GameState, SideId } from '@asl/engine';
import { evaluationTerms, initialSquadEquivalents, sideQuantities } from './eval';
import type { SideQuantities } from './eval';
import { SEARCH_SCENARIOS } from './scenarios';

/** The names of the features, in the order of the vector: 11 numeric ones, then the one-hot group of the 14 search scenarios. */
export const VALUE_FEATURE_NAMES: readonly string[] = Object.freeze([
  'P', 'M', 'A', 'pAtt', 'lAtt', 'aAtt', 'pDef', 'lDef', 'aDef', 'turnFrac', 'seShareAtt',
  ...SEARCH_SCENARIOS.map((id) => 'scn:' + id),
]);

const NO_QUANTITIES: SideQuantities = { p: 0, l: 0, a: 0 };

/**
 * The feature vector of `view` from the point of view of its attacker (`view.attacker`, the seat whose Player Turn it is),
 * whatever `side` is: `side` only stands in for the attacker when the view names none. The order is `VALUE_FEATURE_NAMES`.
 */
export function valueFeatures(view: GameState, side: SideId, engine: Engine): number[] {
  const attacker = view.sides.includes(view.attacker) ? view.attacker : side;
  const defender = otherSide(view, attacker);
  const env = engine.env(view);
  const { scenario } = statics(env);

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
