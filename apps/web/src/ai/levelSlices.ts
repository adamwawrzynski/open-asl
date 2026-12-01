/**
 * The main-thread slices of the real `mcts2` as measured for task 6.2 of app-search-bots (APP-005): the longest uninterrupted
 * stretch of work between two turns of the event loop during one decision of the bot (`decide`: `redactState`, legal actions,
 * planning, rollouts; and the session start), in ms. One cell per (scenario, level, seat): the bot played that seat of the scenario
 * against Heuristic 2 in the other seat, under the app's own game set-up (`newSk1Game`, pixel line of sight), until it had made
 * the decisions counted. `maxMs` is the longest slice of the cell, `p95Ms` the nearest-rank 95th percentile over its decisions,
 * `startMs` the longest slice of the session start. The tests pin what these data decide; they are never re-measured in CI.
 * Harness and limits: see the report of task C (a Node run with a `setImmediate` probe, not a browser).
 * Measured 2026-11-26 on a quiet machine (1-minute load 1.79 before, 3.77 after; the measurement itself is one busy thread).
 * Level `fallback` is the registered bot in a scenario where it plays plain Heuristic 2 (`searchesIn` false).
 */
export interface SliceCell { scenario: string; level: string; seat: string; decisions: number; searches: number; maxMs: number; p95Ms: number; startMs: number }
export const SEARCH_CELLS: readonly SliceCell[] = [
  { scenario: "sk-s7", level: "fast", seat: "am", decisions: 100, searches: 3, maxMs: 1000.1, p95Ms: 4.5, startMs: 0.3 },
  { scenario: "sk-s7", level: "fast", seat: "ge", decisions: 42, searches: 3, maxMs: 838.5, p95Ms: 253.6, startMs: 0 },
  { scenario: "sk-s7", level: "standard", seat: "am", decisions: 100, searches: 3, maxMs: 1001.5, p95Ms: 4.2, startMs: 0 },
  { scenario: "sk-s7", level: "standard", seat: "ge", decisions: 42, searches: 3, maxMs: 838.6, p95Ms: 251.4, startMs: 0 },
  { scenario: "sk-s7", level: "thorough", seat: "am", decisions: 100, searches: 3, maxMs: 991.1, p95Ms: 4.5, startMs: 0 },
  { scenario: "sk-s7", level: "thorough", seat: "ge", decisions: 42, searches: 3, maxMs: 845.2, p95Ms: 254.6, startMs: 0 },
  { scenario: "lma-6", level: "fast", seat: "br", decisions: 110, searches: 3, maxMs: 1543.3, p95Ms: 10.2, startMs: 0 },
  { scenario: "lma-6", level: "fast", seat: "ge", decisions: 58, searches: 3, maxMs: 1754.6, p95Ms: 587.4, startMs: 0 },
  { scenario: "lma-6", level: "standard", seat: "br", decisions: 110, searches: 3, maxMs: 1535.5, p95Ms: 10.8, startMs: 0 },
  { scenario: "lma-6", level: "standard", seat: "ge", decisions: 58, searches: 3, maxMs: 1808, p95Ms: 582.2, startMs: 0.1 },
  { scenario: "lma-6", level: "thorough", seat: "br", decisions: 110, searches: 3, maxMs: 1534.6, p95Ms: 9.9, startMs: 0 },
  { scenario: "lma-6", level: "thorough", seat: "ge", decisions: 58, searches: 3, maxMs: 1781.2, p95Ms: 587.2, startMs: 0 },
  { scenario: "lma-8", level: "fast", seat: "br", decisions: 150, searches: 2, maxMs: 2674.3, p95Ms: 16.7, startMs: 0 },
  { scenario: "lma-8", level: "fast", seat: "ge", decisions: 46, searches: 3, maxMs: 1036.9, p95Ms: 616.9, startMs: 0 },
  { scenario: "lma-8", level: "standard", seat: "br", decisions: 150, searches: 2, maxMs: 2668.1, p95Ms: 17.1, startMs: 0 },
  { scenario: "lma-8", level: "standard", seat: "ge", decisions: 46, searches: 3, maxMs: 1052.4, p95Ms: 493, startMs: 0 },
  { scenario: "lma-8", level: "thorough", seat: "br", decisions: 150, searches: 2, maxMs: 2682, p95Ms: 12.1, startMs: 0 },
  { scenario: "lma-8", level: "thorough", seat: "ge", decisions: 46, searches: 3, maxMs: 1037.4, p95Ms: 569.4, startMs: 0 },
  { scenario: "sk-s28", level: "fast", seat: "ge", decisions: 150, searches: 1, maxMs: 2740.6, p95Ms: 12.9, startMs: 0 },
  { scenario: "sk-s28", level: "fast", seat: "ru", decisions: 150, searches: 2, maxMs: 1500, p95Ms: 19.6, startMs: 0 },
  { scenario: "sk-s28", level: "standard", seat: "ge", decisions: 150, searches: 1, maxMs: 2786.7, p95Ms: 13.2, startMs: 0 },
  { scenario: "sk-s28", level: "standard", seat: "ru", decisions: 150, searches: 2, maxMs: 1499.7, p95Ms: 19.9, startMs: 0 },
  { scenario: "sk-s28", level: "thorough", seat: "ge", decisions: 150, searches: 1, maxMs: 2802.3, p95Ms: 13.3, startMs: 0 },
  { scenario: "sk-s28", level: "thorough", seat: "ru", decisions: 150, searches: 2, maxMs: 1513.7, p95Ms: 19.4, startMs: 0 },
  { scenario: "demo-crossroads", level: "fast", seat: "am", decisions: 62, searches: 3, maxMs: 333.5, p95Ms: 7.2, startMs: 0 },
  { scenario: "demo-crossroads", level: "fast", seat: "ge", decisions: 55, searches: 3, maxMs: 343.5, p95Ms: 267.8, startMs: 0 },
  { scenario: "demo-crossroads", level: "standard", seat: "am", decisions: 71, searches: 3, maxMs: 332.6, p95Ms: 8.7, startMs: 0 },
  { scenario: "demo-crossroads", level: "standard", seat: "ge", decisions: 55, searches: 3, maxMs: 346.6, p95Ms: 216.4, startMs: 0 },
  { scenario: "demo-crossroads", level: "thorough", seat: "am", decisions: 62, searches: 3, maxMs: 328, p95Ms: 7.3, startMs: 0 },
  { scenario: "demo-crossroads", level: "thorough", seat: "ge", decisions: 55, searches: 3, maxMs: 346.4, p95Ms: 135.8, startMs: 0 },
];
export const FALLBACK_CELLS: readonly SliceCell[] = [
  { scenario: "lma-2", level: "fallback", seat: "am", decisions: 150, searches: 0, maxMs: 219, p95Ms: 15.3, startMs: 0.2 },
  { scenario: "lma-2", level: "fallback", seat: "ge", decisions: 141, searches: 0, maxMs: 231.1, p95Ms: 6.9, startMs: 0 },
  { scenario: "lma-4", level: "fallback", seat: "am", decisions: 150, searches: 0, maxMs: 264.1, p95Ms: 36.7, startMs: 0 },
  { scenario: "lma-4", level: "fallback", seat: "ge", decisions: 150, searches: 0, maxMs: 1661.4, p95Ms: 30.9, startMs: 0 },
  { scenario: "sk-s34", level: "fallback", seat: "ge", decisions: 150, searches: 0, maxMs: 2657.5, p95Ms: 122.1, startMs: 0 },
  { scenario: "sk-s34", level: "fallback", seat: "am", decisions: 150, searches: 0, maxMs: 940.1, p95Ms: 149, startMs: 0 },
  { scenario: "sk-s36", level: "fallback", seat: "ru", decisions: 150, searches: 0, maxMs: 2619.1, p95Ms: 182.6, startMs: 0 },
  { scenario: "sk-s36", level: "fallback", seat: "ge", decisions: 150, searches: 0, maxMs: 1091.8, p95Ms: 136, startMs: 0 },
  { scenario: "demo-jungle", level: "fallback", seat: "am", decisions: 70, searches: 0, maxMs: 895.5, p95Ms: 46.7, startMs: 0 },
  { scenario: "demo-jungle", level: "fallback", seat: "ja", decisions: 60, searches: 0, maxMs: 730.6, p95Ms: 22.9, startMs: 0 },
  { scenario: "demo-pacific", level: "fallback", seat: "am", decisions: 150, searches: 0, maxMs: 655, p95Ms: 10.7, startMs: 0 },
  { scenario: "demo-pacific", level: "fallback", seat: "ja", decisions: 101, searches: 0, maxMs: 205.6, p95Ms: 38.2, startMs: 0 },
  { scenario: "lma-5", level: "fallback", seat: "am", decisions: 150, searches: 0, maxMs: 1893, p95Ms: 20.6, startMs: 0 },
  { scenario: "lma-5", level: "fallback", seat: "ge", decisions: 120, searches: 0, maxMs: 521.4, p95Ms: 20.7, startMs: 0 },
  { scenario: "sk-s32", level: "fallback", seat: "ru", decisions: 135, searches: 0, maxMs: 458.7, p95Ms: 8.5, startMs: 0 },
  { scenario: "sk-s32", level: "fallback", seat: "ge", decisions: 150, searches: 0, maxMs: 913, p95Ms: 74.2, startMs: 0 },
  { scenario: "sk-s17", level: "fallback", seat: "br", decisions: 150, searches: 0, maxMs: 1618.1, p95Ms: 53.4, startMs: 0 },
  { scenario: "sk-s17", level: "fallback", seat: "ge", decisions: 150, searches: 0, maxMs: 710.5, p95Ms: 23.6, startMs: 0 },
  { scenario: "sk-s18", level: "fallback", seat: "ge", decisions: 150, searches: 0, maxMs: 407.6, p95Ms: 9.9, startMs: 0 },
  { scenario: "sk-s18", level: "fallback", seat: "ru", decisions: 142, searches: 0, maxMs: 975.3, p95Ms: 4.9, startMs: 0 },
  { scenario: "sk-s30", level: "fallback", seat: "am", decisions: 150, searches: 0, maxMs: 578.8, p95Ms: 30.5, startMs: 0 },
  { scenario: "sk-s30", level: "fallback", seat: "ge", decisions: 145, searches: 0, maxMs: 412.5, p95Ms: 49.9, startMs: 0 },
  { scenario: "sk-s35", level: "fallback", seat: "ge", decisions: 150, searches: 0, maxMs: 288, p95Ms: 41.7, startMs: 0 },
  { scenario: "sk-s35", level: "fallback", seat: "ru", decisions: 150, searches: 0, maxMs: 1004, p95Ms: 34.5, startMs: 0 },
  { scenario: "demo-gun-line", level: "fallback", seat: "am", decisions: 92, searches: 0, maxMs: 368.5, p95Ms: 12.2, startMs: 0 },
  { scenario: "demo-gun-line", level: "fallback", seat: "ge", decisions: 67, searches: 0, maxMs: 392.8, p95Ms: 6, startMs: 0 },
];

/** The recorded slices of every cell of `level`, by level id (the shape `boundDecision` takes). */
export function slicesByLevel(cells: readonly SliceCell[]): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const c of cells) (out[c.level] ??= []).push(c.maxMs, c.startMs);
  return out;
}

/** The recorded slices of the fallback decisions (the maximum of each cell). */
export function fallbackSlices(cells: readonly SliceCell[]): number[] {
  return cells.flatMap((c) => [c.maxMs, c.startMs]);
}
