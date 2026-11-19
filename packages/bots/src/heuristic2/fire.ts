/**
 * Fire policy of Heuristic 2. STUB with the final signature (implemented in a later task): R1's `scoreFireAction`
 * (R1 defaults with this bot's `wFire`); the best fire is taken when it scores at least `fireEndBelow`.
 */
import type { Action } from '@asl/engine';
import { DEFAULT_PARAMS } from '../heuristic/params';
import { scoreFireAction } from '../heuristic/fireScore';
import type { H2Context } from './context';
import type { TurnPlan } from './plan';

/** The fire action to take, or null to leave the decision to the next handler. Equal scores keep the first. */
export function chooseFire(ctx: H2Context, _plan: TurnPlan, legal: Action[]): Action | null {
  const rp = { ...DEFAULT_PARAMS, wFire: ctx.p.wFire };
  let best: Action | null = null;
  let bestScore = -Infinity;
  for (const a of legal) {
    const s = scoreFireAction(ctx.env, ctx.side, a, rp);
    if (s === null) continue;
    if (best === null || s > bestScore) {
      best = a;
      bestScore = s;
    }
  }
  return best !== null && bestScore >= ctx.p.fireEndBelow ? best : null;
}
