import type { Action, Engine, GameState, SideId } from '@asl/engine';
import type { ScenarioDef } from '@asl/rules';

/** Everything a bot needs to start playing one side of one game. */
export interface BotInit {
  scenario: ScenarioDef;
  side: SideId;
  engine: Engine;
  seed: string;
  /** The balance options (side ids) the game was set up with, when the host knows them. */
  balance?: string[];
}

/** One decision request: pick exactly one of `legal`. */
export interface BotChoose {
  /** The state as this side sees it. */
  view: GameState;
  legal: Action[];
  /** Deterministic randomness for the bot (see `rngFor`). */
  rand: () => number;
  budgetMs?: number;
  signal: AbortSignal;
}

/** A bot playing one side of one game. */
export interface BotSession {
  choose(req: BotChoose): Promise<Action>;
  dispose(): void;
}

export interface BotDescription {
  params: Record<string, unknown>;
  paramsHash: string;
}

/** A bot implementation; creates one session per game and side. */
export interface BotRuntime {
  id: string;
  name: string;
  version: string;
  describe(): BotDescription;
  supports(scenario: ScenarioDef, side: SideId): boolean;
  start(init: BotInit): Promise<BotSession>;
}
