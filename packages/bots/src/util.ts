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

/** Deterministic RNG in [0, 1) for one (seed, side, bot) triple: mulberry32 seeded from a hash of the triple. */
export function rngFor(seed: string, side: SideId, botId: string): () => number {
  const h = sha256Hex(`${seed}|${side}|${botId}`);
  return mulberry32(parseInt(h.slice(0, 8), 16));
}
