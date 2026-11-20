import type { Withheld } from './levels';

/**
 * Bots the picker must not offer, each with the reason (APP-006): a search bot whose default level cannot meet the 100 ms
 * bound of APP-005 is listed here with the measurement that showed it. EMPTY in the shipped code: nothing is withheld
 * until a search bot is delivered and measured. An entry needs a non-empty reason (`withheldFor` throws without one).
 */
export const WITHHELD_BOTS: readonly Withheld[] = [];
