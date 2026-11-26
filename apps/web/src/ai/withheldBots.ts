import type { Withheld } from './levels';

/**
 * Bots the picker must not offer, each with the reason (APP-006): a search bot whose default level cannot meet the 100 ms
 * bound of APP-005 is listed here with the measurement that showed it. An entry needs a non-empty reason (`withheldFor`
 * throws without one). The recorded slices are in `levelSlices.ts`, the decision is pinned by `test/levelBound.test.ts`.
 *
 * `mcts2` (task 6.2, 2026-11-26, Node harness with a setImmediate probe, the app's own pixel-LOS game set-up): in every one of
 * the five slowest search scenarios and both seats, at every level (8, 16 and 32 simulations; the default 16 is the registered
 * bot), a decision holds the main thread longer than 100 ms, and so do plain Heuristic 2 decisions in the fallback
 * scenarios. The slices come from single steps between two yields of the cooperative loop (a profile of one scenario points at the pixel line
 * of sight inside Heuristic 2's planning, which plain decisions run too), not from the number of simulations, so no level can be kept. Lift this entry
 * when a step is bounded (a finer yield inside planning, or a cheaper line of sight) and the slices are measured again.
 */
export const WITHHELD_BOTS: readonly Withheld[] = [
  {
    id: 'mcts2',
    reason:
      'main-thread slices exceed the 100 ms bound (APP-005): longest uninterrupted slice measured on the slowest scenarios (sk-s7, lma-6, lma-8, sk-s28, demo-crossroads, both seats): fast 2741 ms, standard 2787 ms (the default level), thorough 2802 ms; fallback 2658 ms in plain Heuristic 2 decisions (sk-s34)',
  },
];
