import { PLAYABLE_SCENARIOS, scenarioById } from '@asl/content';
import { scenarioRuleset, type ScenarioDef } from '@asl/rules';
import { findBot } from '@asl/bots';

/** The Starter Kit scenarios the bots can play (a bot plays only the Starter Kit rules for now). */
export const ARENA_SCENARIOS: ScenarioDef[] = PLAYABLE_SCENARIOS.filter((s) => scenarioRuleset(s) === 'starter-kit');

export interface ArenaSetup {
  scenario: ScenarioDef;
  seed: string;
  /** The bot id for each of the scenario's sides, in the order the card lists them. */
  bots: [string, string];
}

/** The match the address asks for (`?scenario=&seed=&a=&b=`), or null when it names no scenario the bots can play. */
export function arenaFromParams(params: URLSearchParams): ArenaSetup | null {
  const scenario = scenarioById(params.get('scenario') ?? '');
  if (!scenario || !ARENA_SCENARIOS.includes(scenario)) return null;
  const bot = (key: string) => {
    const id = params.get(key) ?? '';
    // A remote bot is registered later (from the saved addresses); the match then shows an error if it is missing.
    return findBot(id) || id.startsWith('remote:') ? id : 'random';
  };
  return { scenario, seed: params.get('seed') || 'arena', bots: [bot('a'), bot('b')] };
}

export function arenaPath(setup: ArenaSetup): string {
  const q = new URLSearchParams({ scenario: setup.scenario.id, seed: setup.seed, a: setup.bots[0], b: setup.bots[1] });
  return `/app/bots?${q}`;
}

/** A fresh seed for a match nobody asked a seed for. */
export const newArenaSeed = (): string => Math.random().toString(36).slice(2, 10);
