import type { Piece } from '@asl/engine';
import { isVehicleDef } from '../common/pieces';
import type { CounterDef, ScenarioForce } from '../common/statics';

/*
 * A force that enters "having already expended" MF or MP records the amount on each counter as the numeric
 * `entryMfSpent` tag. The card's amounts are resolved here, once, when the counter is created, so that nothing
 * downstream sees anything but a number.
 */

export const ENTRY_SPENT_TAG = 'entryMfSpent';

/**
 * The MF/MP a counter of an entering force starts with already expended, or undefined for none.
 *
 * A number (`mfSpent`, `mpSpent`) applies to every counter of the force, as it always has. `mpSpent: 'half'` (S36: "AFV
 * having expended half of their MP") applies to vehicles only: each spends half its printed MP allowance, and a
 * fraction rounds the spent amount UP (the vehicle keeps the smaller remainder: the rules text is silent on rounding,
 * so this takes the cautious side). Infantry and other counters of the same force are not AFV and enter with their
 * full MF.
 */
export function entrySpentFor(setup: Extract<ScenarioForce['setup'], { kind: 'enter' }>, def: CounterDef): number | undefined {
  const spent = setup.mfSpent ?? setup.mpSpent;
  if (spent === 'half') return isVehicleDef(def) ? Math.ceil(def.mp / 2) : undefined;
  return spent ? spent : undefined;
}

/** The MF/MP an entering counter has already expended (0 once it is on the map or when none were). */
export function entrySpentOf(p: Piece): number {
  if (p.loc.kind !== 'offboard') return 0;
  const spent = p.tags[ENTRY_SPENT_TAG];
  return typeof spent === 'number' ? spent : 0;
}
