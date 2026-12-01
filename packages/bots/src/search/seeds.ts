/**
 * Dice of the rollouts (SRC-003). A redacted view carries the constant generator `VIEW_RNG`, so a rollout that rolled
 * dice from it would roll the same dice every time; every rollout starts instead from a fresh generator seeded from the
 * match seed, the seat, the search index and the rollout index. The macro-actions simulated at one rollout index share
 * the seed (common random numbers), so their values are compared on identical dice.
 */
import { seedRng } from '@asl/engine';
import type { GameState, SideId } from '@asl/engine';

/**
 * The seed string of one rollout: a pure, injective function of its four inputs (a JSON array, so no separator can
 * be confused with a seed character). It does not end in the antithetic marker of `seedRng`, so the rollout dice of a
 * mirrored match seed are an ordinary stream, not the mirror of another one.
 */
export function rolloutSeed(matchSeed: string, seat: SideId, searchIndex: number, rolloutIndex: number): string {
  return JSON.stringify(['rollout', matchSeed, seat, searchIndex, rolloutIndex]);
}

/** `view` with its generator replaced by the one of the rollout seed `seed`; the view itself is not changed. */
export function viewWithSeed(view: GameState, seed: string): GameState {
  return { ...view, rng: seedRng(seed) };
}

/** `view` with its generator replaced by the one of `rolloutSeed(...)`; the view itself is not changed. */
export function seededView(view: GameState, matchSeed: string, seat: SideId, searchIndex: number, rolloutIndex: number): GameState {
  return viewWithSeed(view, rolloutSeed(matchSeed, seat, searchIndex, rolloutIndex));
}
