/** Shared helper of the imitation tests: positions taken from short seeded Heuristic 2 against Heuristic 2 games (the harness the R4 value tests use). */
import { newGame, scenarioById } from '@asl/content';
import { redactState } from '@asl/rules';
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

/** EVERY decision with at least 2 legal actions of a seeded H2-vs-H2 game of the scenario (up to `stepCap` decisions), in play order. */
export async function allPositions(id: string, opts: { seed?: string; stepCap?: number } = {}): Promise<Position[]> {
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
  return all.map((p) => ({ ...p, engine }));
}

/** `n` positions, evenly spread over the decisions with at least 2 legal actions of a seeded H2-vs-H2 game of the scenario (up to `stepCap` decisions). */
export async function positions(id: string, n: number, opts: { seed?: string; stepCap?: number } = {}): Promise<Position[]> {
  return pickEvenly(await allPositions(id, opts), n);
}

/**
 * A position of lma-4 (random-driver play, first decision of the Rally Phase) in which the owner of the decision cannot see a piece of the
 * other side: `hidden` is in `state.pieces` and not in the owner's redacted view.
 */
export function hiddenPiecePosition(): { engine: Engine; state: GameState; owner: SideId; view: GameState; hidden: string } {
  const sc = scenarioById('lma-4')!;
  const { engine, state: s0 } = newGame(sc, 'hid', { los: 'grid' });
  let state = s0;
  for (let i = 0; i < 300 && !state.result; i++) {
    const dec = engine.currentDecision(state)!;
    const view = redactState(engine, state, dec.owner);
    const hidden = Object.keys(state.pieces).find((id) => !view.pieces[id] && state.pieces[id]!.side !== dec.owner);
    const legal = engine.legalActions(state, dec.owner);
    if (hidden !== undefined && legal.length > 0) return { engine, state, owner: dec.owner, view, hidden };
    state = engine.submit(state, legal[0]!).state;
  }
  throw new Error('no position with a hidden piece found');
}
