/**
 * The rollout simulator of the search bots (SRC-002, SRC-003, SRC-006, SRC-009): from a redacted view and a seat it plays
 * truncated Heuristic 2 against Heuristic 2 and values the position it reaches with `evaluate` (EVL-001), or with the `valueFn` of the spec (the learned value of VAL-006).
 *
 * Shape of a rollout. Player Turns are counted as the engine does: the `(turn, attacker)` pair of the state is the
 * Player Turn (`attacker` is the side whose Player Turn it is), and a rollout is cut at the FIRST state of the next
 * Player Turn, before any decision of it. The view must be in a Player Turn of the seat. Segment 1 plays the rest of
 * that Player Turn and then `opponentTurns` opponent Player Turns (own Player Turns that fall in between, when
 * `opponentTurns` > 1, are played by the seat); with `preset2` segment 2 follows: the next own Player Turn and again
 * `opponentTurns` opponent Player Turns. A game that ends inside the rollout ends it early and is valued by `evaluate` from
 * the engine outcome.
 *
 * Players. The seat plays Heuristic 2 with `base` + the segment's preset (all of its decisions, defensive ones included);
 * the other side plays Heuristic 2 at its DEFAULT parameters (SRC-006). Every rollout builds its own policy (hence its own
 * memory: plan, loop caps) for each side, lazily, and a new one for the seat when segment 2 starts. Heuristic 2's tie-break
 * generator `rand` is `rngFor(rolloutSeed, side, 'h2-rollout')`, one per side and rollout. Two things follow from "a new
 * policy for the seat when segment 2 starts", both deliberate and deterministic: the seat's tie-break stream `rand` RESTARTS
 * with the new policy (the same seed again, so segment 2 draws the numbers segment 1 drew first), and the opponent's policy,
 * memory and stream persist across the segments (it plays one continuous game at its default parameters).
 *
 * Truncation. A rollout that stops for any reason other than a Player Turn boundary or the end of the game (the action cap,
 * a position without a decision, a decision without legal actions) is still valued by `evaluate`, but reports why in
 * `RolloutResult.truncated` and is counted in `SimStats.truncated`, so a caller can tell a degraded value from a normal one.
 *
 * Legal actions of every decision are `legalActions` of the simulated state, on an engine built from the bot's own
 * ruleset and statics (the line-of-sight mode included) that does not deep-freeze. The simulated state is the whole state
 * in every `SEARCH_SCENARIO` (SRC-001), so it is handed to Heuristic 2 as its view without a `redactState` per decision.
 *
 * Cooperative time-slicing (SRC-009): between engine actions the `Slicer` reads an injectable clock and awaits a
 * yield to the event loop when `sliceMs` ms have passed since the last one, then checks the abort signal. The clock only
 * decides when to yield; no value depends on it.
 */
import { Engine } from '@asl/engine';
import type { Action, GameState, SideId } from '@asl/engine';
import type { BotChoose, BotInit } from '../types';
import { rngFor } from '../util';
import { mergeParams2 } from '../heuristic2/params';
import type { Heuristic2Params } from '../heuristic2/params';
import { createHeuristic2Policy } from '../heuristic2/policy';
import { evaluate } from './eval';
import { rolloutSeed, viewWithSeed } from './seeds';

/** Work (ms) after which the simulator yields to the event loop (SRC-009). */
export const DEFAULT_SLICE_MS = 30;
/** Safety cap on the engine actions of one rollout (a whole H2 game takes at most about 1500). */
export const DEFAULT_MAX_ROLLOUT_ACTIONS = 5000;

/** Counters the simulator adds to; plain numbers, never read by it (SRC-007). */
export interface SimStats {
  /** Rollouts completed. */
  rollouts: number;
  /** Engine actions played in rollouts (aborted ones included). */
  actions: number;
  /** Clock milliseconds spent in rollouts (yields included). */
  wallMs: number;
  /** Rollouts completed that stopped early for a `RolloutTruncation` reason (a subset of `rollouts`). */
  truncated: number;
}

export interface SliceOptions {
  /** Work in ms after which to yield; default 30, `0` or `Infinity` never yields (the arena). Negative or NaN is a `RangeError`. */
  sliceMs?: number;
  /** The clock; default `performance.now`. */
  now?: () => number;
  /** Checked at every yield; when aborted the yield rejects with an `AbortError`. */
  signal?: AbortSignal;
}

/** Decides when a simulation yields; share one across the rollouts of a search so the 30 ms count across them. */
export interface Slicer {
  /** Call between engine actions: `undefined` when no yield is due, else the promise to await. */
  check(): Promise<void> | undefined;
  /** The clock of the slicer. */
  now(): number;
  /** Yields made so far. */
  readonly yields: number;
}

/** The error of a search stopped through its signal: `name` is `AbortError`. */
export function abortError(): Error {
  return new DOMException('The search was aborted', 'AbortError');
}

/** A slicer for `opts`. */
export function createSlicer(opts: SliceOptions = {}): Slicer {
  const sliceMs = opts.sliceMs ?? DEFAULT_SLICE_MS;
  if (Number.isNaN(sliceMs) || sliceMs < 0) throw new RangeError(`sliceMs must be 0, Infinity or a positive number of ms, got ${sliceMs}`);
  const now = opts.now ?? ((): number => performance.now());
  const signal = opts.signal;
  const off = sliceMs === 0 || sliceMs === Infinity;
  let last = off ? 0 : now();
  let yields = 0;
  const yieldNow = async (): Promise<void> => {
    yields++;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    last = now();
    if (signal?.aborted) throw abortError();
  };
  return {
    check: () => (off || now() - last < sliceMs ? undefined : yieldNow()),
    now,
    get yields() {
      return yields;
    },
  };
}

/** What to simulate. The seat is `init.side` and the match seed `init.seed`. */
export interface RolloutSpec {
  init: BotInit;
  /** The redacted view of the seat, in a Player Turn of the seat. */
  view: GameState;
  /** The bot's Heuristic 2 parameters (overrides of the defaults). */
  base: Partial<Heuristic2Params>;
  /** The overrides of the first own segment, on top of `base`. */
  preset: Partial<Heuristic2Params>;
  /** The overrides of the second own segment (depth 2), on top of `base`; absent: one segment. */
  preset2?: Partial<Heuristic2Params>;
  /** Opponent Player Turns per segment (0 only without `preset2`). */
  opponentTurns: number;
  searchIndex: number;
  rolloutIndex: number;
  /** Cap on the engine actions of the rollout; default 5000. */
  maxActions?: number;
  /** The valuation of the position the rollout stops at, for the seat; default `evaluate` (EVL-001). The learned value (VAL-006) is given here. */
  valueFn?: (view: GameState, side: SideId, engine: Engine) => number;
}

export interface RunOptions extends SliceOptions {
  /** A slicer shared with other rollouts. It replaces `sliceMs`, `now` and `signal`: giving any of them with it is an error. */
  slicer?: Slicer;
  stats?: SimStats;
}

/** Why a rollout stopped before its Player Turn boundary without the game being over. */
export type RolloutTruncation = 'maxActions' | 'noDecision' | 'noLegalActions';

export interface RolloutResult {
  /** `evaluate(final, seat)`, or the `valueFn` of the spec. */
  value: number;
  /** The position the rollout stopped at. */
  final: GameState;
  /** `null` when the rollout reached its boundary or the game ended, else why it stopped early (the value is of the position reached). */
  truncated: RolloutTruncation | null;
}

type Policy = (req: BotChoose) => Action;

const simEngines = new WeakMap<Engine, Engine>();

/** The engine rollouts run on: the bot's ruleset and statics, no deep-freeze. Built once per bot engine (it holds no game state). */
export function simEngineFor(engine: Engine): Engine {
  let sim = simEngines.get(engine);
  if (!sim) {
    sim = new Engine(engine.ruleset, engine.statics, { unfrozen: true });
    simEngines.set(engine, sim);
  }
  return sim;
}

/** The Player Turn of a state as a key: the `(turn, attacker)` pair. */
export const playerTurnOf = (s: GameState): string => `${s.turn}|${s.attacker}`;

/** Plays the rollout described by `spec` and returns the value and the final position. */
export async function simulateRollout(spec: RolloutSpec, run: RunOptions = {}): Promise<RolloutResult> {
  const { init, view, opponentTurns } = spec;
  const seat = init.side;
  if (view.attacker !== seat) throw new Error(`rollout: the view must be in a Player Turn of ${seat}, it is the Player Turn of ${view.attacker}`);
  const segments = spec.preset2 ? 2 : 1;
  if (!Number.isInteger(opponentTurns) || opponentTurns < 0 || (segments === 2 && opponentTurns < 1)) {
    throw new RangeError(`rollout: opponentTurns must be a whole number >= 0 (>= 1 with a second preset), got ${opponentTurns}`);
  }
  // Player Turns alternate, so a segment is the own turn plus `opponentTurns` opponent turns and the own turns between them.
  const segmentLength = opponentTurns === 0 ? 1 : 2 * opponentTurns;
  if (run.slicer && (run.sliceMs !== undefined || run.now !== undefined || run.signal !== undefined)) {
    throw new RangeError('rollout: a slicer replaces sliceMs, now and signal, do not give them together with one');
  }
  const slicer = run.slicer ?? createSlicer(run);
  const stats = run.stats;
  const maxActions = spec.maxActions ?? DEFAULT_MAX_ROLLOUT_ACTIONS;
  const engine = simEngineFor(init.engine);
  const seed = rolloutSeed(init.seed, seat, spec.searchIndex, spec.rolloutIndex);
  const signal = new AbortController().signal;
  const startedAt = slicer.now();

  const policies = new Map<SideId, Policy>();
  const rands = new Map<SideId, () => number>();
  let seatParams = mergeParams2({ ...spec.base, ...spec.preset });
  const policyOf = (side: SideId): Policy => {
    let p = policies.get(side);
    if (!p) {
      p = createHeuristic2Policy({ ...init, side, engine }, side === seat ? seatParams : mergeParams2());
      policies.set(side, p);
      rands.set(side, rngFor(seed, side, 'h2-rollout'));
    }
    return p;
  };

  let state: GameState = viewWithSeed(view, seed);
  let key = playerTurnOf(state);
  let turnIndex = 0;
  let played = 0;
  let truncated: RolloutTruncation | null = null;
  try {
    while (!state.result) {
      const k = playerTurnOf(state);
      if (k !== key) {
        key = k;
        turnIndex++;
        if (turnIndex === segments * segmentLength) break;
        if (turnIndex === segmentLength) {
          seatParams = mergeParams2({ ...spec.base, ...spec.preset2 });
          policies.delete(seat);
        }
      }
      // After the boundary check: a cap that is exactly the length of the rollout is not a truncation.
      if (played >= maxActions) {
        truncated = 'maxActions';
        break;
      }
      const decision = engine.currentDecision(state);
      if (!decision) {
        truncated = 'noDecision';
        break;
      }
      const legal = engine.legalActions(state, decision.owner);
      if (legal.length === 0) {
        truncated = 'noLegalActions';
        break;
      }
      const policy = policyOf(decision.owner);
      const action = policy({ view: state, legal, rand: rands.get(decision.owner)!, signal });
      state = engine.submit(state, action).state;
      played++;
      if (stats) stats.actions++;
      const pending = slicer.check();
      if (pending) await pending;
    }
    if (stats) {
      stats.rollouts++;
      if (truncated) stats.truncated++;
    }
    return { value: (spec.valueFn ?? evaluate)(state, seat, engine), final: state, truncated };
  } finally {
    if (stats) stats.wallMs += slicer.now() - startedAt;
  }
}

/** The value of one rollout (see `simulateRollout`). */
export async function rollout(spec: RolloutSpec, run: RunOptions = {}): Promise<number> {
  return (await simulateRollout(spec, run)).value;
}
