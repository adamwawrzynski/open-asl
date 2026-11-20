/**
 * The state evaluation of the search bots (EVL-001, EVL-002): own goal progress minus the opponent's, both from
 * Heuristic 2's parameter-free goal tree on the same view, in [-1, 1]. A finished game is read from the engine outcome.
 * Pure: no random numbers, no clock, no state kept between calls, the view is never mutated.
 */
import { otherSide } from '@asl/rules';
import type { Engine, GameState, SideId } from '@asl/engine';
import { buildGoalTree } from '../heuristic2/vc';
import type { GoalTree } from '../heuristic2/vc';

const clip = (x: number): number => Math.min(1, Math.max(-1, x));

/**
 * The progress in [0, 1] of a goal tree: its roots are an OR, so the best root. A side without a goal tree (no roots,
 * e.g. a pure defender) has progress 0.
 */
export function progressOf(tree: GoalTree): number {
  let best = 0;
  for (const r of tree.roots) if (Number.isFinite(r.progress) && r.progress > best) best = r.progress;
  return Math.min(1, best);
}

/**
 * Value of `view` for `side` in [-1, 1]: +1 when `side` has won, -1 when it has lost, 0 for a draw (from
 * `view.result`, the engine outcome); otherwise the progress of `side` minus the progress of its opponent. `engine`
 * supplies the query environment `buildGoalTree` reads the view through; it is not mutated and not otherwise used.
 */
export function evaluate(view: GameState, side: SideId, engine: Engine): number {
  if (view.result) {
    const w = view.result.winner;
    return w === null || w === undefined ? 0 : w === side ? 1 : -1;
  }
  const env = engine.env(view);
  const own = progressOf(buildGoalTree(env, side));
  const other = otherSide(view, side);
  // No opponent (a one-sided position) means no opponent goal tree: progress 0.
  const opponent = other === undefined ? 0 : progressOf(buildGoalTree(env, other));
  return clip(own - opponent);
}
