import { heuristicBot } from './heuristic';
import { heuristic2Bot, heuristic2LegacyBot, heuristic2TunedWipBot, heuristic2DefenderWipABot, heuristic2DefenderWipBBot, heuristic2PlayFixesBot } from './heuristic2';
import { passBot } from './pass';
import { randomBot } from './random';
import { makeMcts2Bot } from './search/mcts';
import type { BotRuntime } from './types';

/**
 * `mcts2`, delivered (SEA-006): its default `sims` is the primary budget that passed validation (SEA-004). The factory fixes the
 * id; only the name is replaced, by a picker-friendly one.
 */
const mcts2Bot: BotRuntime = { ...makeMcts2Bot(), name: 'Search (mcts2)' };

/** Bots by the id a match stores. Built-in bots are listed here; remote ones join and leave via `registerBot`. */
export const BOTS: Record<string, BotRuntime> = {
  random: randomBot,
  pass: passBot,
  heuristic: heuristicBot,
  heuristic2: heuristic2Bot,
  'heuristic2-t0': heuristic2TunedWipBot,
  'heuristic2-d1': heuristic2DefenderWipABot,
  'heuristic2-d2': heuristic2DefenderWipBBot,
  'heuristic2-f1': heuristic2PlayFixesBot,
  mcts2: mcts2Bot,
  'heuristic2-v20': heuristic2LegacyBot,
};

/** The built-in bots a player can pick by name (the `tactician` id is an alias older matches carry, not a choice). */
export const BOT_CHOICES: { id: string; name: string }[] = Object.values(BOTS).map((b) => ({ id: b.id, name: b.name }));

/** The registered bot with exactly this id, or undefined (inherited keys such as `toString` are not bots). */
export function findBot(id: string): BotRuntime | undefined {
  return Object.hasOwn(BOTS, id) ? BOTS[id] : undefined;
}

/** Makes `bot` available under its `id`, replacing any bot registered under the same id. */
export function registerBot(bot: BotRuntime): void {
  BOTS[bot.id] = bot;
}

export function unregisterBot(id: string): void {
  delete BOTS[id];
}

/** Every registered bot, built-in and remote. */
export function registeredBots(): BotRuntime[] {
  return Object.values(BOTS);
}

/** What a match with this bot id plays: `tactician` and unknown ids fall back to the random bot rather than leaving the seat dead. */
export function resolveBot(id: string): BotRuntime {
  return findBot(id) ?? randomBot;
}
