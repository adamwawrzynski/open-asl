import { PLAYABLE_SCENARIOS, scenarioById } from '@asl/content';
import { scenarioRuleset, type ScenarioDef } from '@asl/rules';
import { REMOTE_PREFIX, findBot } from '@asl/bots';

/** The Starter Kit scenarios the bots can play (a bot plays only the Starter Kit rules for now). */
export const ARENA_SCENARIOS: ScenarioDef[] = PLAYABLE_SCENARIOS.filter((s) => scenarioRuleset(s) === 'starter-kit');

export interface ArenaSetup {
  scenario: ScenarioDef;
  seed: string;
  /** The bot id for each of the scenario's sides, in the order the card lists them. */
  bots: [string, string];
}

/** A bot id the arena accepts: a built-in or registered one, or a remote one (registered later, from the saved addresses). */
const knownBotId = (id: string): boolean => !!findBot(id) || id.startsWith(REMOTE_PREFIX);

/**
 * The match the address asks for (`?scenario=&seed=&a=&b=`), or null when it names no scenario the bots can play or
 * does not describe a game: a bare `?scenario=` only chooses the scenario on the setup screen.
 */
export function arenaFromParams(params: URLSearchParams): ArenaSetup | null {
  const scenario = scenarioById(params.get('scenario') ?? '');
  if (!scenario || !ARENA_SCENARIOS.includes(scenario)) return null;
  if (!(['seed', 'a', 'b'] as const).some((key) => params.get(key))) return null;
  const bot = (key: string) => {
    const id = params.get(key) ?? '';
    // A remote bot is registered later (from the saved addresses); the match then shows an error if it is missing.
    return knownBotId(id) ? id : 'random';
  };
  return { scenario, seed: params.get('seed') || 'arena', bots: [bot('a'), bot('b')] };
}

export function arenaPath(setup: ArenaSetup): string {
  const q = new URLSearchParams({ scenario: setup.scenario.id, seed: setup.seed, a: setup.bots[0], b: setup.bots[1] });
  return `/app/bots?${q}`;
}

/** The arena setup screen with `scenario` chosen: the lobby sends the member here to pick the two bots before the game starts. */
export function arenaSetupPath(scenario: ScenarioDef): string {
  return `/app/bots?${new URLSearchParams({ scenario: scenario.id })}`;
}

/** Where the arena setup remembers the last chosen bots in this browser (JSON `[botA, botB]`). */
export const ARENA_BOTS_KEY = 'asl.arenaBots';
const DEFAULT_ARENA_BOTS: [string, string] = ['random', 'random'];

/** The bots chosen last time, each seat falling back to `random` when it is missing, unknown or the storage is unusable. */
export function readArenaBots(): [string, string] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(ARENA_BOTS_KEY) ?? 'null');
    if (Array.isArray(raw)) {
      const [a, b]: unknown[] = raw;
      const seat = (id: unknown, fallback: string) => (typeof id === 'string' && knownBotId(id) ? id : fallback);
      return [seat(a, DEFAULT_ARENA_BOTS[0]), seat(b, DEFAULT_ARENA_BOTS[1])];
    }
  } catch {
    // Unavailable or corrupt storage: the default bots.
  }
  return [...DEFAULT_ARENA_BOTS];
}

export function writeArenaBots(bots: [string, string]): void {
  try {
    localStorage.setItem(ARENA_BOTS_KEY, JSON.stringify(bots));
  } catch {
    // A private window: the choice lasts this visit only.
  }
}

/** A fresh seed for a match nobody asked a seed for. */
export const newArenaSeed = (): string => Math.random().toString(36).slice(2, 10);
