import { findBot, loadManifest, registerBot, registerManifestBots, remoteBot, type BotRuntime } from '@asl/bots';
import { SHIPPED_LEVELS, defaultLevel, levelsFor, resolveLevel, withheldFor, type Level, type LevelSetup, type LevelTable } from './levels';

/** Where the player's remote bot addresses (single bots and bot lists) are remembered in this browser. */
export const BOT_ENDPOINTS_KEY = 'asl.botEndpoints';
/** The bot the player chose to play "The computer" (overrides the bot the match was created with). */
export const COMPUTER_BOT_KEY = 'asl.computerBot';
/** The bot that plays "The computer" in a browser that has not chosen one: the newest tuned Heuristic 2 snapshot. */
export const DEFAULT_COMPUTER_BOT = 'heuristic2-t0';

/** The strength level the player chose per bot: a JSON map from bot id to level id. The default level is never stored. */
export const COMPUTER_BOT_LEVEL_KEY = 'asl.computerBotLevel';
export interface StoredEndpoints {
  endpoints: string[];
  manifests: string[];
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export function readStoredEndpoints(): StoredEndpoints {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(BOT_ENDPOINTS_KEY) ?? 'null');
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      const r = raw as Record<string, unknown>;
      return { endpoints: strings(r['endpoints']), manifests: strings(r['manifests']) };
    }
  } catch {
    // Unavailable or corrupt storage: nothing is remembered.
  }
  return { endpoints: [], manifests: [] };
}

/** Remembers `url` (a bot address or a bot list address); a no-op in a browser that will not store. */
export function rememberEndpoint(kind: keyof StoredEndpoints, url: string): void {
  const stored = readStoredEndpoints();
  if (stored[kind].includes(url)) return;
  stored[kind].push(url);
  try {
    localStorage.setItem(BOT_ENDPOINTS_KEY, JSON.stringify(stored));
  } catch {
    // A private window: the address lasts this visit only.
  }
}

export function readComputerBot(): string | null {
  try {
    return localStorage.getItem(COMPUTER_BOT_KEY) || null;
  } catch {
    return null;
  }
}

/**
 * The player's saved choice, else `DEFAULT_COMPUTER_BOT`. The default is never written to storage, so a later change of it reaches everyone who has not chosen.
 * A saved bot that is withheld (APP-006) is not played: the default is (the saved choice stays in storage).
 */
export function computerBotChoice(setup: Pick<LevelSetup, 'withheld'> = SHIPPED_LEVELS): string {
  const saved = readComputerBot();
  return saved !== null && withheldFor(saved, setup) === undefined ? saved : DEFAULT_COMPUTER_BOT;
}

export function writeComputerBot(id: string): void {
  try {
    localStorage.setItem(COMPUTER_BOT_KEY, id);
  } catch {
    // A private window: the choice lasts this visit only.
  }
}

/** The remembered level ids by bot id. Unavailable or corrupt storage means none; entries that are not strings are dropped. */
export function readComputerBotLevels(): Record<string, string> {
  const levels: Record<string, string> = {};
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(COMPUTER_BOT_LEVEL_KEY) ?? 'null');
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      for (const [bot, level] of Object.entries(raw)) if (typeof level === 'string' && bot !== '__proto__') levels[bot] = level;
    }
  } catch {
    // Unavailable or corrupt storage: nothing is remembered.
  }
  return levels;
}

/**
 * The level `botId` plays at: the remembered one, else (also when the remembered id is not in `table` any more) the
 * table's default. `table` must be a valid table (exactly one default level).
 */
export function computerBotLevel(botId: string, table: LevelTable): Level {
  const levels = readComputerBotLevels();
  return resolveLevel(table, Object.hasOwn(levels, botId) ? levels[botId] : undefined)!;
}

/**
 * The level id to hand to `useComputerOpponent` for `botId`: the remembered or default level of a bot that has a table in
 * `setup` and is offered (registered, not withheld); undefined for any other bot, which then plays as before.
 */
export function computerLevelId(botId: string, setup: LevelSetup = SHIPPED_LEVELS): string | undefined {
  const table = levelsFor(botId, setup);
  return table ? computerBotLevel(botId, table).id : undefined;
}

/**
 * Remembers `levelId` for `botId`. The default level is never written: choosing it removes the entry (and the key, when no
 * other bot has one). A no-op where storage is unavailable.
 */
export function writeComputerBotLevel(botId: string, levelId: string, table: LevelTable): void {
  const levels = readComputerBotLevels();
  if (levelId === defaultLevel(table)?.id) {
    if (!Object.hasOwn(levels, botId)) return;
    delete levels[botId];
  } else {
    levels[botId] = levelId;
  }
  try {
    if (Object.keys(levels).length === 0) localStorage.removeItem(COMPUTER_BOT_LEVEL_KEY);
    else localStorage.setItem(COMPUTER_BOT_LEVEL_KEY, JSON.stringify(levels));
  } catch {
    // A private window: the choice lasts this visit only.
  }
}

// Connections made this page load, so that two seats (or a re-render) share one `/describe` call per address.
const connected = new Map<string, Promise<BotRuntime[]>>();

/** Connects a saved bot address and registers it. Concurrent and repeated calls share one attempt; a failure is retried next time. */
function connect(key: string, make: () => Promise<BotRuntime[]>): Promise<BotRuntime[]> {
  let p = connected.get(key);
  if (!p) {
    p = make();
    connected.set(key, p);
    p.catch(() => connected.delete(key));
  }
  return p;
}

/** Registers a bot the player just added, so a later `restoreRemoteBots` does not describe it again. */
export function adoptRemoteBot(url: string, bot: BotRuntime): void {
  registerBot(bot);
  connected.set(`e:${url}`, Promise.resolve([bot]));
}

/** Connects a bot list and registers its bots; returns them with the entries that were skipped. */
export async function connectManifest(url: string): Promise<{ bots: BotRuntime[]; warnings: string[] }> {
  const entries = await loadManifest(url);
  const bots = await registerManifestBots(entries);
  connected.set(`m:${url}`, Promise.resolve(bots));
  return { bots, warnings: [...entries.warnings, ...bots.warnings] };
}

/**
 * Registers the remote bots saved in this browser (single addresses and bot lists). An address that cannot be
 * reached is skipped with a console warning: whoever asks for that bot then finds it missing and shows an error.
 * Resolves when every address has answered, failed or timed out (each request is limited to 30 s) or, when `until` is
 * given, as soon as `until()` holds after an address finished: the rest keep connecting in the background.
 */
export function restoreRemoteBots(until?: () => boolean): Promise<void> {
  const { endpoints, manifests } = readStoredEndpoints();
  const attempts: Promise<unknown>[] = [
    ...endpoints.map((url) =>
      connect(`e:${url}`, async () => {
        const bot = await remoteBot(url);
        registerBot(bot);
        return [bot];
      }).catch((e: unknown) => console.warn(`Saved bot ${url} is not available`, e)),
    ),
    ...manifests.map((url) =>
      connect(`m:${url}`, async () => {
        const entries = await loadManifest(url);
        const bots = await registerManifestBots(entries);
        for (const w of [...entries.warnings, ...bots.warnings]) console.warn(w);
        return bots;
      }).catch((e: unknown) => console.warn(`Saved bot list ${url} is not available`, e)),
    ),
  ];
  return new Promise<void>((resolve) => {
    let pending = attempts.length;
    if (pending === 0) return resolve();
    for (const attempt of attempts) {
      void attempt.then(() => {
        pending--;
        if (pending === 0 || until?.()) resolve();
      });
    }
  });
}

/**
 * The bot to play with `id`, or null when it is a remote bot that is not registered (even after restoring the saved
 * ones). Returns as soon as the bot is registered, without waiting for a slow or dead saved address.
 */
export async function findRemoteBot(id: string): Promise<BotRuntime | null> {
  const known = findBot(id);
  if (known) return known;
  await restoreRemoteBots(() => findBot(id) !== undefined);
  return findBot(id) ?? null;
}

/** Forgets this page load's connections (tests). */
export function forgetRemoteBots(): void {
  connected.clear();
}
