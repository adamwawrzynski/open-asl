/** Shared helper of the imitation tests: positions taken from short seeded Heuristic 2 against Heuristic 2 games (the harness the R4 value tests use). */
import { newGame, scenarioById } from '@asl/content';
import type { Action, Engine, GameState, SideId } from '@asl/engine';
import { heuristic2Bot } from '../src';
import type { BotRuntime } from '../src';
import { playMatch } from './harness';

export interface Position {
  /** An engine of the scenario (the harness plays with `los: 'grid'`, as here; the engine holds no game state). */
  engine: Engine;
  /** The true state the decision was asked in. */
  state: GameState;
  side: SideId;
  /** The redacted view of `side`. */
  view: GameState;
  legal: Action[];
}

/** Evenly spread `n` items (all of them when fewer). */
export function pickEvenly<T>(items: T[], n: number): T[] {
  if (items.length <= n) return items;
  const out: T[] = [];
  for (let i = 0; i < n; i++) out.push(items[Math.floor((i * items.length) / n)]!);
  return out;
}

/** `n` positions, evenly spread over the decisions with at least 2 legal actions of a seeded H2-vs-H2 game of the scenario (up to `stepCap` decisions). */
export async function positions(id: string, n: number, opts: { seed?: string; stepCap?: number } = {}): Promise<Position[]> {
  const sc = scenarioById(id)!;
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = heuristic2Bot;
  const all: Omit<Position, 'engine'>[] = [];
  await playMatch({
    scenario: sc,
    seed: opts.seed ?? 'imd',
    bots,
    stepCap: opts.stepCap ?? 400,
    onDecision: (ev) => {
      if (ev.legal.length >= 2) all.push({ state: ev.real, side: ev.side, view: ev.view, legal: ev.legal });
    },
  });
  const { engine } = newGame(sc, opts.seed ?? 'imd', { los: 'grid' });
  return pickEvenly(all, n).map((p) => ({ ...p, engine }));
}
