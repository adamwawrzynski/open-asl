/**
 * Per-game statistics of a search bot (SRC-007), shared by `greedy2` and `mcts2`. They are counters only: a bot adds to
 * them and never reads them to decide anything, so reading them (or not) cannot change a decision. A session keeps one
 * `SearchStats` for its game and hands out copies through `SearchSession.stats()`.
 */
import type { BotSession } from '../types';

export interface SearchStats {
  /** Decisions asked of the session: every `choose`, an aborted one and its retry included. */
  decisions: number;
  /**
   * Decisions that ran a search: `greedy2` evaluated at least two candidates, `mcts2` ran its rollouts. A search that failed
   * (swallowed error) counts, one that was aborted does not (its `choose` rejects and the retry searches again).
   */
  searches: number;
  /** Rollouts completed (0 for `greedy2`), counted when their search ends: a search that was aborted leaves no trace here. */
  rollouts: number;
  /** Rollouts (a subset of `rollouts`) that stopped before their Player Turn boundary without the game being over (`RolloutTruncation`): their value is degraded. 0 for `greedy2`. */
  truncatedRollouts: number;
  /** Milliseconds of wall-clock time spent in search. Never an input of a decision. */
  wallMs: number;
  /** How often each preset was chosen by a search (empty for `greedy2`). */
  presetCounts: Record<string, number>;
  /** Decisions played as plain Heuristic 2 because the scenario is not a search scenario (SRC-001). */
  fallbacks: number;
  /** Errors thrown inside a search that were swallowed: the decision fell back to Heuristic 2's own choice. */
  swallowedErrors: number;
  /** `greedy2` only (0 for `mcts2`): searches in which the candidates' values were not all equal. */
  unequalDecisions: number;
  /** The message of the last swallowed error, for diagnosis (`null` when there was none). */
  lastError: string | null;
}

/** A bot session that also reports its statistics; `stats()` returns a copy, so a caller cannot change the counters. */
export interface SearchSession extends BotSession {
  stats(): SearchStats;
}

export function newSearchStats(): SearchStats {
  return { decisions: 0, searches: 0, rollouts: 0, truncatedRollouts: 0, wallMs: 0, presetCounts: {}, fallbacks: 0, swallowedErrors: 0, unequalDecisions: 0, lastError: null };
}

/** A copy of `stats` that shares nothing with it. */
export function copySearchStats(stats: SearchStats): SearchStats {
  return { ...stats, presetCounts: { ...stats.presetCounts } };
}

/** The share of searches (not of decisions) whose candidates' values were not all equal; 0 when there was no search. */
export function unequalShare(stats: SearchStats): number {
  return stats.searches === 0 ? 0 : stats.unequalDecisions / stats.searches;
}
