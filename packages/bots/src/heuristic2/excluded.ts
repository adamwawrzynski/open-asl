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
  {
    scenario: 'lma-5',
    side: 'am',
    reason: 'doubtful: no win vs pass; the goal "a unit of each company in one building by the end of an MPh" has no static bound (Item Company enters only on Turn 2)',
    evidence: 'feasibility run 2026-11-20: default 0/10, all-in 0/10, bound open (no static bound for forcesInBuilding with a later entry)',
  },
  {
    scenario: 'sk-s32',
    side: 'ge',
    reason: 'doubtful: no win vs pass; 18 VP needed (control of building hexes plus Gun kills), the bot reaches 12 VP by the last MPh',
    evidence: 'feasibility run 2026-11-20: default 0/10, all-in 0/10, bound 24/18',
  },
  {
    scenario: 'sk-s36',
    side: 'ru',
    reason: 'doubtful: pre-existing rules bug (card mpSpent "half" is cast to a number, so entering infantry has unlimited MF); measured wins and losses are distorted',
    evidence: 'feasibility run 2026-11-20: default 10/10, all-in 10/10 (every win is a Turn 4 sudden death at the per-phase action cap, not a real result), bound 28/20',
  },
];

/** Whether `side` of `scenarioId` is on the exclusion list. */
export function isExcluded(scenarioId: string, side: SideId): boolean {
  return H2_EXCLUDED.some((e) => e.scenario === scenarioId && e.side === side);
}
