/** Infantry movement of Heuristic 2. STUB with the final signature (implemented in a later task): never moves. */
import type { Action } from '@asl/engine';
import type { H2Context } from './context';
import type { TurnPlan } from './plan';

/** The movement action to take (move.start / move.step / ...), or null to leave the decision to the next handler. */
export function chooseMove(_ctx: H2Context, _plan: TurnPlan, _legal: Action[]): Action | null {
  return null;
}
