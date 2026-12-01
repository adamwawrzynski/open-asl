import { findBot, type BotRuntime } from '@asl/bots';
import { MCTS2_LEVELS, shippedLevelDeps } from './levelTables';
import { KNOWN_SLOW_BOTS } from './knownSlowBots';
import { WITHHELD_BOTS } from './withheldBots';

/**
 * Strength levels of a search bot (app-search-bots, APP-001..APP-003, APP-005, APP-006). A level is an app-side
 * configuration of the one registered bot: it has an id, a label, a simulation count and the measured rating that the
 * leaderboard report gave it. The shipped tables are in `levelTables.ts` and the shipped setup wires the real factory and
 * predicate of `@asl/bots` into `deps`; a test provides its own setup with a stub.
 */

export interface Level {
  id: string;
  label: string;
  /** Simulation count, accepted by the bot's factory. */
  sims: number;
  /** Measured rating from the leaderboard report that defined the level. */
  rating: number;
  /** The one level whose `sims` equals the bot's registered default. */
  default?: true;
}

export type LevelTable = readonly Level[];

/** A bot the app does not offer, and why (APP-006). The reason is never empty. */
export interface Withheld {
  id: string;
  reason: string;
}

/**
 * A bot the app offers although its measured slices exceed the 100 ms bound of APP-005 (APP-006 exception, owner decision):
 * its id, the longest measured slice in ms and why it is offered. The reason is never empty. The picker shows a note for it.
 */
export interface KnownSlow {
  id: string;
  maxMs: number;
  reason: string;
}

/** What the level module needs from the bots package, injected: phase A passes a stub, phase B the exports of `@asl/bots`. */
export interface LevelDeps {
  /** Builds the bot for a configuration; throws when it is invalid (like `makeMcts2Bot`). */
  factory(config: { sims: number }): BotRuntime;
  /** True when the bot really searches in this scenario (false: it plays as Heuristic 2). */
  searchesIn(scenario: string): boolean;
  /** The `sims` of the registered bot, the validated primary budget. */
  registeredDefaultSims: number;
}

/** Everything the app knows about levels, as one injectable value. */
export interface LevelSetup {
  /** Level tables by bot id. */
  tables: Readonly<Record<string, LevelTable>>;
  /** Null: no level can be built (a setup without dependencies, e.g. a test of the dormant mechanism). */
  deps: LevelDeps | null;
  /** Bots the picker must not list. */
  withheld: readonly Withheld[];
  /** Bots that are offered although they exceed the bound, each with a note in the picker; absent means none. */
  knownSlow?: readonly KnownSlow[];
}

/** The shipped setup: the table of `mcts2`, the real `@asl/bots` dependencies, the list of withheld bots (none) and the known-slow bots (`mcts2`). */
export const SHIPPED_LEVELS: LevelSetup = { tables: { mcts2: MCTS2_LEVELS }, deps: shippedLevelDeps(), withheld: WITHHELD_BOTS, knownSlow: KNOWN_SLOW_BOTS };

export const DEFAULT_BOUND_MS = 100;

/** The table of `botId` as it is (a valid table lists its levels in increasing `sims`, see `validateLevelTable`); null unless the bot has a table, is registered, and is not withheld. */
export function levelsFor(botId: string, setup: LevelSetup = SHIPPED_LEVELS): LevelTable | null {
  if (!Object.hasOwn(setup.tables, botId)) return null;
  if (findBot(botId) === undefined || withheldFor(botId, setup) !== undefined) return null;
  return setup.tables[botId]!;
}

/** The level flagged as default, or undefined when the table has none. */
export function defaultLevel(table: LevelTable): Level | undefined {
  return table.find((l) => l.default === true);
}

/** Problems with a table (empty list: well formed). A table with a problem is a build-time error caught by tests. */
export function validateLevelTable(table: LevelTable, deps: Pick<LevelDeps, 'factory' | 'registeredDefaultSims'>): string[] {
  const problems: string[] = [];
  if (table.length === 0) problems.push('the table is empty');
  const defaults = table.filter((l) => l.default === true);
  if (defaults.length !== 1) problems.push(`the table must have exactly one default level, it has ${defaults.length}`);
  else if (defaults[0]!.sims !== deps.registeredDefaultSims) {
    problems.push(`the default level ${defaults[0]!.id} has sims ${defaults[0]!.sims}, not the registered default ${deps.registeredDefaultSims}`);
  }
  if (new Set(table.map((l) => l.id)).size !== table.length) problems.push('level ids must be unique');
  table.forEach((l, i) => {
    if (typeof l.id !== 'string' || l.id === '') problems.push(`level ${i} has no id`);
    if (typeof l.label !== 'string' || l.label === '') problems.push(`level ${l.id} has no label`);
    if (typeof l.rating !== 'number' || !Number.isFinite(l.rating)) problems.push(`level ${l.id} has no rating`);
    if (i > 0 && !(l.sims > table[i - 1]!.sims)) problems.push(`sims must be strictly increasing: level ${l.id} has ${l.sims} after ${table[i - 1]!.sims}`);
    try {
      deps.factory({ sims: l.sims });
    } catch (e) {
      problems.push(`the factory refuses sims ${String(l.sims)} of level ${l.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
  return problems;
}

/** The level `levelId` of `table`; an id that is not in the table gives the default level. Undefined only for a table without a default. */
export function resolveLevel(table: LevelTable, levelId: string | null | undefined): Level | undefined {
  return table.find((l) => l.id === levelId) ?? defaultLevel(table);
}

export interface BuiltLevelBot {
  runtime: BotRuntime;
  level: Level;
  /** False when the scenario is one where the bot plays as Heuristic 2: no search, so the registry bot and its identity. */
  searching: boolean;
}

/**
 * The bot to play `botId` at level `levelId` (an unknown id means the default level). The default level, and any level
 * in a scenario where the bot does not search, is the registered bot itself; any other level is built through the
 * injected factory. Null for a bot without a table, a withheld or unregistered bot, or when no dependencies are injected.
 * `scenario` is optional: without it the bot is assumed to search.
 */
export function buildLevelBot(botId: string, levelId: string | null | undefined, setup: LevelSetup = SHIPPED_LEVELS, scenario?: string): BuiltLevelBot | null {
  const table = levelsFor(botId, setup);
  const registered = findBot(botId);
  if (!table || !registered || !setup.deps) return null;
  const level = resolveLevel(table, levelId);
  if (!level) return null;
  const searching = scenario === undefined || setup.deps.searchesIn(scenario);
  if (!searching || level.default === true) return { runtime: registered, level, searching };
  return { runtime: setup.deps.factory({ sims: level.sims }), level, searching };
}

/**
 * What the app records as the bot that played: `<id>@<version>`, plus `+sims=<n>` when `level` has a simulation count that
 * differs from the registered bot's own default (read from the registered bot's `describe()`). Pass no level where the bot
 * did not search (APP-003).
 */
export function botIdentity(runtime: BotRuntime, level?: Pick<Level, 'sims'>): string {
  const base = `${runtime.id}@${runtime.version}`;
  const registeredSims = findBot(runtime.id)?.describe().params['sims'];
  if (!level || typeof registeredSims !== 'number' || level.sims === registeredSims) return base;
  return `${base}+sims=${level.sims}`;
}

/** True when no measured uninterrupted slice (ms) exceeds the bound (default 100 ms). An empty list meets it. */
export function meetsBound(slices: readonly number[], boundMs: number = DEFAULT_BOUND_MS): boolean {
  return slices.every((s) => s <= boundMs);
}

/** A withheld entry; the reason must not be blank. */
export function withhold(id: string, reason: string): Withheld {
  if (reason.trim() === '') throw new Error(`withholding ${id} needs a reason`);
  return { id, reason };
}

/** The entry of `botId` in the list of withheld bots, or undefined. An entry without a reason is a mistake in the list and throws, so the bot is never offered by accident. */
export function withheldFor(botId: string, setup: Pick<LevelSetup, 'withheld'> = SHIPPED_LEVELS): Withheld | undefined {
  const entry = setup.withheld.find((w) => w.id === botId);
  if (entry && entry.reason.trim() === '') throw new Error(`the withheld bot ${botId} has no reason`);
  return entry;
}

/** A known-slow entry; the reason must not be blank. */
export function knownSlow(id: string, maxMs: number, reason: string): KnownSlow {
  if (reason.trim() === '') throw new Error(`listing ${id} as known slow needs a reason`);
  return { id, maxMs, reason };
}

/** The entry of `botId` in the list of known-slow bots, or undefined. An entry without a reason is a mistake in the list and throws. */
export function knownSlowFor(botId: string, setup: Pick<LevelSetup, 'knownSlow'> = SHIPPED_LEVELS): KnownSlow | undefined {
  const entry = setup.knownSlow?.find((k) => k.id === botId);
  if (entry && entry.reason.trim() === '') throw new Error(`the known-slow bot ${botId} has no reason`);
  return entry;
}

export type BoundDecision =
  | { kind: 'ok'; table: LevelTable }
  | { kind: 'trimmed'; table: LevelTable; removed: string[] }
  | { kind: 'withheld'; entry: Withheld };

/**
 * What the measured slices decide (APP-005, APP-006): a tabled level that does not meet the bound is removed, the bot is
 * withheld with a reason when its default level fails or when a fallback decision (`opts.fallbackSlices`) fails. A level
 * with no measurement does not meet the bound. `slicesByLevel` is keyed by level id.
 */
export function boundDecision(
  botId: string,
  table: LevelTable,
  slicesByLevel: Readonly<Record<string, readonly number[]>>,
  opts: { boundMs?: number; fallbackSlices?: readonly number[] } = {},
): BoundDecision {
  const bound = opts.boundMs ?? DEFAULT_BOUND_MS;
  if (opts.fallbackSlices && !meetsBound(opts.fallbackSlices, bound)) {
    return { kind: 'withheld', entry: withhold(botId, `a fallback decision (plain Heuristic 2) exceeds ${bound} ms`) };
  }
  const failing = table.filter((l) => {
    const slices = slicesByLevel[l.id];
    return slices === undefined || !meetsBound(slices, bound);
  });
  const def = failing.find((l) => l.default === true);
  if (def) return { kind: 'withheld', entry: withhold(botId, `the default level ${def.id} (sims ${def.sims}) does not meet the ${bound} ms bound`) };
  if (failing.length === 0) return { kind: 'ok', table };
  return { kind: 'trimmed', table: table.filter((l) => !failing.includes(l)), removed: failing.map((l) => l.id) };
}
