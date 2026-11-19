import type { Action, Engine, GameState } from '@asl/engine';

/**
 * A bot policy: given the engine's concrete legal actions for the side to move, pick one.
 *
 * This is the seam for stronger opponents. A policy sees the whole `GameState`, so a real bot (a trained model, a
 * search) plugs in here: register it under an id in `BOT_POLICIES`. Match documents carry that id in
 * `computer.bot`, so a difficulty level is just another id.
 */
export type BotPolicy = (legal: Action[], ctx: { state: GameState; engine: Engine; rand: () => number }) => Action;

const ENDS_THE_TURN = new Set(['endPhase', 'defPass']);

/**
 * Uniformly random among the legal actions, except that it prefers doing something to ending the phase or passing
 * (three picks in four), so it plays on rather than idling through every phase. Same rule as the engine's own
 * random self-play (`@asl/content` `pickMostlyDoing`).
 */
export const randomPolicy: BotPolicy = (legal, { rand }) => {
  const doing = legal.filter((a) => !ENDS_THE_TURN.has(a.type));
  const pool = doing.length > 0 && rand() < 0.75 ? doing : legal;
  return pool[Math.floor(rand() * pool.length)]!;
};

/** Bots by the id a match stores in `computer.bot`. Matches created before a bot existed say 'tactician'. */
export const BOT_POLICIES: Record<string, BotPolicy> = {
  random: randomPolicy,
  tactician: randomPolicy,
};

/** The bots a player can pick by name (the `tactician` id is an alias older matches carry, not a choice). */
export const BOT_CHOICES: { id: string; name: string }[] = [{ id: 'random', name: 'Random legal moves' }];

/** What a match with this bot id plays: unknown ids fall back to the random bot rather than leaving the seat dead. */
export function policyFor(bot: string): BotPolicy {
  return BOT_POLICIES[bot] ?? randomPolicy;
}

/**
 * The action `side` plays next under `policy`, or null when it is not that side's move (or the game is over).
 * The action is complete: side and decision id included.
 */
export function chooseBotAction(engine: Engine, state: GameState, side: string, policy: BotPolicy, rand: () => number = Math.random): Action | null {
  const decision = engine.currentDecision(state);
  if (!decision || decision.owner !== side || state.result) return null;
  const legal = engine.legalActions(state, side);
  if (legal.length === 0) return null;
  return policy(legal, { state, engine, rand });
}

/** A short phrase for the status line: what the computer just did. */
export function captionFor(action: Action): string {
  switch (action.type) {
    case 'endPhase':
      return 'ended the phase';
    case 'defPass':
      return 'held its fire';
    case 'move.start':
    case 'move.step':
    case 'vmove.start':
      return 'moved';
    case 'move.end':
      return 'stopped moving';
    case 'fire':
    case 'defFire':
    case 'fire.ordnance':
    case 'defFire.ordnance':
      return 'fired';
    case 'advance':
      return 'advanced';
    default:
      return action.type;
  }
}
