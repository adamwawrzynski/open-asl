import type { Action, Engine, GameState, SideId } from '@asl/engine';
import { redactState } from '@asl/rules';
import type { BotSession } from './types';

/**
 * The action `side` plays next with `session`, or null when it is not that side's move, the game is over, or there
 * is nothing legal. The bot only sees `redactState(...)`; `legal` comes from the real state. `opts.rand` defaults to
 * `Math.random` (not reproducible): a caller that needs determinism passes `rngFor(...)`, one per (game, side) reused
 * for every decision.
 */
export async function decide(
  engine: Engine,
  state: GameState,
  side: SideId,
  session: BotSession,
  opts: { rand?: () => number; budgetMs?: number; signal?: AbortSignal } = {},
): Promise<Action | null> {
  const decision = engine.currentDecision(state);
  if (!decision || decision.owner !== side || state.result) return null;
  const legal = engine.legalActions(state, side);
  if (legal.length === 0) return null;
  return session.choose({
    view: redactState(engine, state, side),
    legal,
    rand: opts.rand ?? Math.random,
    budgetMs: opts.budgetMs,
    signal: opts.signal ?? new AbortController().signal,
  });
}
