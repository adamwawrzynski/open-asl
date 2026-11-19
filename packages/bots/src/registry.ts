import { passBot } from './pass';
import { randomBot } from './random';
import type { BotRuntime } from './types';

/** Bots by the id a match stores. */
export const BOTS: Record<string, BotRuntime> = {
  random: randomBot,
  pass: passBot,
};

/** The bots a player can pick by name (the `tactician` id is an alias older matches carry, not a choice). */
export const BOT_CHOICES: { id: string; name: string }[] = Object.values(BOTS).map((b) => ({ id: b.id, name: b.name }));

/** What a match with this bot id plays: `tactician` and unknown ids fall back to the random bot rather than leaving the seat dead. */
export function resolveBot(id: string): BotRuntime {
  return BOTS[id] ?? randomBot;
}
