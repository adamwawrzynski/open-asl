import { FALLBACK_CELLS, SEARCH_CELLS, type SliceCell } from './levelSlices';
import type { KnownSlow } from './levels';

/**
 * Bots the app offers although their measured main-thread slices exceed the 100 ms bound of APP-005 (APP-006 exception).
 * Owner decision, 2026-11-26: `mcts2` is offered at every level (and its plain Heuristic 2 fallback) although task 6.2 measured
 * every level above the bound; the picker shows a note while it is chosen. KNOWN LIMITATION: the page can freeze for up to
 * ~2.8 s on one decision in the slow scenarios (Node measurement, pixel line of sight; a browser may be slower). The measured
 * maxima come from `levelSlices.ts`. Lift the entry when a step is bounded upstream and the slices are measured again; a bot the
 * owner chooses to withhold instead belongs in `withheldBots.ts`, never in both lists.
 */
const maxOf = (cells: readonly SliceCell[], level?: string): number =>
  Math.max(...cells.filter((c) => level === undefined || c.level === level).flatMap((c) => [c.maxMs, c.startMs]));
const round = (ms: number): number => Math.round(ms);

// (a blank reason throws in `knownSlowFor`, and `knownSlowBots.test.ts` pins this entry; this module imports no runtime from `levels.ts`, which imports it)
export const KNOWN_SLOW_BOTS: readonly KnownSlow[] = [
  {
    id: 'mcts2',
    maxMs: maxOf([...SEARCH_CELLS, ...FALLBACK_CELLS]),
    reason: `offered despite the 100 ms bound of APP-005 — user decision 2026-11-26 — page freezes up to ~2.8 s per decision in slow scenarios; longest uninterrupted slice measured on the slowest scenarios (sk-s7, lma-6, lma-8, sk-s28, demo-crossroads, both seats): fast ${round(maxOf(SEARCH_CELLS, 'fast'))} ms, standard ${round(maxOf(SEARCH_CELLS, 'standard'))} ms (the default level), thorough ${round(maxOf(SEARCH_CELLS, 'thorough'))} ms; fallback ${round(maxOf(FALLBACK_CELLS))} ms in plain Heuristic 2 decisions (sk-s34)`,
  },
];
