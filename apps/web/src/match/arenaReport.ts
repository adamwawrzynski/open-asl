import type { Action, GameResult } from '@asl/engine';
import type { AarDoc, AarPlayer } from '@asl/platform';
import type { ArenaSetup } from './arenaSetup';
import { findBot } from '@asl/bots';
import { botLabel } from '../ai/bots';

/**
 * The after action report of an arena game, built here from the seed and the actions the two bots played (nothing
 * was saved, so there is no server copy). Loaded on demand: replaying a whole game takes a moment, and the report
 * code stays out of the lobby's bundle until someone asks for it.
 */
export async function buildArenaReport(setup: ArenaSetup, actions: Action[], result: GameResult): Promise<AarDoc> {
  const { buildAar } = await import('@asl/aar');
  const { scenario, seed, bots } = setup;
  const players: Record<string, AarPlayer> = {};
  scenario.sides.forEach((s, i) => {
    const found = findBot(bots[i === 0 ? 0 : 1]);
    const bot = found ? botLabel(found) : bots[i === 0 ? 0 : 1];
    players[s.side] = { uid: null, nickname: `Computer (${bot})`, computer: true };
  });
  const now = new Date();
  return buildAar(scenario, seed, actions, { matchId: `arena-${seed}`, mode: 'computer', competition: 'friendly', players, result, playedAt: now, createdAt: now, durationMin: null });
}
