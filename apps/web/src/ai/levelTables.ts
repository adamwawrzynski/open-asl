import { findBot, makeMcts2Bot, searchesIn } from '@asl/bots';
import type { LevelDeps, LevelTable } from './levels';

/**
 * The level table of `mcts2` (app-search-bots, APP-001; task 6.1).
 *
 * Source: the SEA-005 report `open-asl-rl/reports/2026-11-26-leaderboard-search-bots.md` (RL branch `feat/r3-search`, commit
 * ab20a98), sections "Rating", "Attack/Defence leaderboard" and "Rating versus compute". Pin: the engine of the fork at
 * 078a6ff, the RL repository at ab20a98. The `rating` of a level is the report's pass-anchored global Elo of `mcts2` at that
 * many simulations: 8 sims 1970, 16 sims 1947, 32 sims 1981. CAVEAT: the three ratings are statistically indistinguishable (the
 * differences are within the report's confidence intervals), so the levels are named by their THINKING BUDGET and not by a
 * difficulty: the measured ratings do not order them, and the labels must not suggest that a higher level plays better.
 * Greedy 2 and 128 simulations are in the report but are not levels (128 does not fit the affordability rule of SEA-003 and was
 * not offered; Greedy 2 is not a search level). The default level is the registered bot's own budget (16, the primary budget of
 * SEA-004/SEA-006), which `validateLevelTable` and the tests check against `describe().params.sims` of the registered bot.
 *
 * What the main-thread measurement of task 6.2 decided (APP-005) is recorded in `levelSlices.ts` and pinned by a test.
 */
export const MCTS2_LEVELS: LevelTable = [
  { id: 'fast', label: 'Fast (8 simulations)', sims: 8, rating: 1970 },
  { id: 'standard', label: 'Standard (16 simulations)', sims: 16, rating: 1947, default: true },
  { id: 'thorough', label: 'Thorough (32 simulations)', sims: 32, rating: 1981 },
];

/** The shipped dependencies: the real factory and predicate of `@asl/bots`, and the `sims` of the registered `mcts2`. */
export function shippedLevelDeps(): LevelDeps {
  const registered = findBot('mcts2');
  const sims = registered?.describe().params['sims'];
  if (typeof sims !== 'number') throw new Error('mcts2 is not registered, or its describe() has no sims: the level table has no default to match');
  return { factory: makeMcts2Bot, searchesIn, registeredDefaultSims: sims };
}
