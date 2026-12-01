/**
 * The scenario sets of the search bots (SRC-001). Search runs only where a bot's redacted view equals the true state
 * (except for the rng), i.e. in the 14 perfect-information scenarios; everywhere else a search bot plays plain Heuristic 2.
 */

/** The 14 perfect-information scenarios a search bot searches in. */
export const SEARCH_SCENARIOS: readonly string[] = [
  'sk-s7', 'sk-s8', 'sk-s19', 'sk-s28', 'sk-s29', 'sk-s31', 'sk-s33',
  'lma-6', 'lma-7', 'lma-8', 'lma-9', 'lma-10', 'demo-crossroads', 'demo-armor',
];

/**
 * The other 13 playable scenarios, where a search bot falls back to plain Heuristic 2: the six hidden-information ones
 * (HIP, secret weapons, concealment, secret length), the five in which an emplaced gun crew starts hidden (HIP: the
 * enemy view omits those pieces) and the two unrated ones (`lma-5`, `sk-s32`).
 */
export const FALLBACK_SCENARIOS: readonly string[] = [
  'lma-2', 'lma-4', 'sk-s34', 'sk-s36', 'demo-jungle', 'demo-pacific', 'lma-5', 'sk-s32',
  'sk-s17', 'sk-s18', 'sk-s30', 'sk-s35', 'demo-gun-line',
];

const SEARCH_SET: ReadonlySet<string> = new Set(SEARCH_SCENARIOS);

/** Whether a search bot searches (rather than falls back to Heuristic 2) in the scenario. */
export function isSearchScenario(id: string): boolean {
  return SEARCH_SET.has(id);
}

/** `searchesIn(scenario)` of the application interface (SRC-009): true exactly for the 14 `SEARCH_SCENARIOS`, given a scenario or its id. */
export function searchesIn(scenario: string | { id: string }): boolean {
  return isSearchScenario(typeof scenario === 'string' ? scenario : scenario.id);
}
