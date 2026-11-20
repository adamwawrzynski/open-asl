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
    reason:
      'excluded by controller ruling (deviates from "measured feasible: remove"): measured class is feasible, but the results are suspected to be distorted by a pre-existing rules bug (card mpSpent "half" cast as number at movement.ts:615, so entering infantry presumably has unlimited MF); re-measure after the rules fix',
    evidence:
      'feasibility run 2026-11-20: default 10/10, all-in 10/10, bound 28/20; wins end on Turn 4 by sudden death with 155 actions in one phase (inferred link to the bug); one traced game (d0): 48 exit VP, armour 36 (T3485 x4, IS2) and infantry 12, so armour alone meets the 20 VP and the wins may be legitimate',
  },
];

/** Whether `side` of `scenarioId` is on the exclusion list. */
export function isExcluded(scenarioId: string, side: SideId): boolean {
  return H2_EXCLUDED.some((e) => e.scenario === scenarioId && e.side === side);
}
