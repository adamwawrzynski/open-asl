/** Whether this build ships a computer opponent. */
export const COMPUTER_AVAILABLE: boolean = true;
/** The seat a computer opponent takes (its uid is not a user's). */
export const COMPUTER_UID = 'computer';
/** What players call the computer opponent. */
export const COMPUTER_NAME = 'the computer';

/**
 * Per-scenario limits on the sides the computer may play. A scenario with no entry here is not limited: the
 * built-in bot picks among the engine's legal actions, so it can sit at either side of any Starter Kit scenario.
 * A stronger bot that only understands some scenarios lists them here (`scenarioId -> sides it can play`; an
 * empty list means it cannot play that scenario at all).
 */
export const COMPUTER_OPPONENTS: Record<string, string[]> = {};

/** The sides of `scenario` the computer opponent can play. */
export function computerSides(scenario: { id: string; sides: readonly { side: string }[] }): string[] {
  return COMPUTER_OPPONENTS[scenario.id] ?? scenario.sides.map((s) => s.side);
}
