import { hashValue, sha256Hex } from '@asl/engine';
import type { Action, SideId } from '@asl/engine';

/** Action types that end the current step instead of doing something. */
export const END_TYPES: readonly string[] = ['endPhase', 'defPass', 'move.end'];

export function isEndAction(a: Action): boolean {
  return END_TYPES.includes(a.type);
}

/** Order-independent hash of a bot's parameters. */
export function paramsHash(params: Record<string, unknown>): string {
  return hashValue(params);
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A per-bot seed derived from the game seed: a hash of the (seed, side, bot) triple. Deterministic, and it does not
 * reveal the game seed (the dice come from `seedRng(seed)`), so it is what a remote bot gets instead of the seed.
 */
export function derivedSeed(seed: string, side: SideId, botId: string): string {
  return sha256Hex(`${seed}|${side}|${botId}`);
}

/**
 * Deterministic RNG in [0, 1) for one (seed, side, bot) triple: mulberry32 seeded from `derivedSeed`. Create ONE
 * per (game, side) and reuse it for every decision; a fresh one per decision repeats the same first values.
 */
export function rngFor(seed: string, side: SideId, botId: string): () => number {
  return mulberry32(parseInt(derivedSeed(seed, side, botId).slice(0, 8), 16));
}
