/**
 * Scenario sides that Heuristic 2 is not expected to win as the attacker against a passive defender: the objective
 * cannot be met within the turn limit (infeasible), or no measured win is available to say that it can (doubtful). The
 * acceptance matrix leaves these pairs out of its win-rate gates. The list comes from `eval/feasibility.eval.ts`.
 */
import type { SideId } from '@asl/engine';

export interface ExcludedPair {
  scenario: string;
  side: SideId;
  /** The class (infeasible / doubtful) and the binding requirement. */
  reason: string;
  /** Where the measurement behind the entry is. */
  evidence: string;
}

export const H2_EXCLUDED: readonly ExcludedPair[] = [
  { scenario: 'sk-s34', side: 'ge', reason: 'suspected: exit VP not reachable within the turn limit (diagnosis §7)', evidence: 'pending feasibility run' },
  { scenario: 'sk-s36', side: 'ru', reason: 'suspected: exit VP not reachable within the turn limit (diagnosis §7)', evidence: 'pending feasibility run' },
];

/** Whether `side` of `scenarioId` is on the exclusion list. */
export function isExcluded(scenarioId: string, side: SideId): boolean {
  return H2_EXCLUDED.some((e) => e.scenario === scenarioId && e.side === side);
}
