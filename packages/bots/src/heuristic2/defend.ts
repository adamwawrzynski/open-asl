/**
 * Defender postures of Heuristic 2 (the side has no offensive victory conditions). STUB with the final signature: the
 * postures (hold / against exit / against clear) are implemented in a later task; for now every stack holds in place.
 */
import type { HexId, QueryEnv, SideId } from '@asl/engine';
import type { Heuristic2Params } from './params';
import type { Assignment, StackInfo } from './roles';
import type { ThreatMap } from './threat';
import type { TurnBudget } from './turns';
import type { GoalTree } from './vc';

export type Posture = 'hold' | 'exit' | 'clear';

/** Roles of a defending side from the attacker's goal tree. Stub: posture `hold`, every stack HOLD in place. */
export function defendAssignments(
  _env: QueryEnv,
  _side: SideId,
  stacks: StackInfo[],
  _opponent: GoalTree,
  _threat: ThreatMap,
  _budget: TurnBudget,
  _p: Heuristic2Params,
): { posture: Posture; assignments: Assignment[]; goalHexes: HexId[] } {
  return {
    posture: 'hold',
    assignments: stacks.map((stack) => ({ stack, role: 'hold', goalId: null, goalHex: stack.hex, path: null })),
    goalHexes: [],
  };
}
