import type { Withheld } from './levels';

/**
 * Bots the picker must not offer, each with the reason (APP-006): a search bot whose default level cannot meet the 100 ms
 * bound of APP-005 is listed here with the measurement that showed it. An entry needs a non-empty reason (`withheldFor`
 * throws without one). The recorded slices are in `levelSlices.ts`, the decision is pinned by `test/levelBound.test.ts`.
 *
 * Empty since 2026-11-26: task 6.2 measured `mcts2` above the bound at every level (the recorded slices and the decision are pinned by
 * `test/levelBound.test.ts`), and the owner decided to offer it anyway, so it is in `knownSlowBots.ts` instead (APP-006 exception).
 * A bot is never in both lists; a bot the owner chooses to withhold is added here with its reason.
 */
export const WITHHELD_BOTS: readonly Withheld[] = [];
