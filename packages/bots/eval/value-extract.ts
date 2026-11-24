/**
 * Replay extractor for the learned state value (VAL-004): the pure parts. It replays recorded arena games with the engine
 * (the same verified replay as the gate extractor: every action accepted, the checkpoint hashes, the result) and writes
 * one row per Player Turn end: the feature vector of the attacker's view at the first state of the next Player Turn
 * (before any decision of it, exactly where the gate observes) and the label, whether the scenario attacker won.
 * The runner is `value-extract.eval.ts`.
 */
import { MIRROR } from '@asl/engine';
import { redactState } from '@asl/rules';
import { isSearchScenario } from '../src/search/scenarios';
import { VALUE_FEATURE_NAMES, valueFeatures } from '../src/search/value';
import { PlayerTurnTracker, replayVerified } from './gate-extract';
import type { GateRecord } from './gate-extract';

/** One training / test row, the interface of the trainer (RL repo). */
export interface ValueRow {
  scenario: string;
  /** The record's `key`: unique per (scenario, seed, mirror, bot pairing). */
  game: string;
  /** The record's seed as recorded. */
  seed: string;
  /** The seed without a `MIRROR` suffix: the cluster of a game and its mirrored twin. */
  baseSeed: string;
  mirror: boolean;
  /** The number k (1-based) of the Player Turn that ended. */
  turn: number;
  attackerWon: boolean;
  /** `valueFeatures` of the attacker's view, in `VALUE_FEATURE_NAMES` order. */
  features: number[];
}

/** Bots whose games say nothing about play of a decided bot (VAL-004). */
const UNDECIDED_BOTS: ReadonlySet<string> = new Set(['random', 'pass']);
export const SKIP_SEAT = 'pass or random seat';
export const SKIP_SCENARIO = 'not a search scenario';

/** At the state that ends Player Turn `endedTurn` (null: none ended): a row, a finished position, or nothing. Every k counts. */
export function valueBoundary(endedTurn: number | null, finished: boolean): 'row' | 'finished' | 'none' {
  if (endedTurn === null) return 'none';
  return finished ? 'finished' : 'row';
}

export interface ValueExtraction {
  rows: ValueRow[];
  /** Player Turn ends at which the game was already finished (no row; counted). */
  finished: number;
  /** The game has no winner (draw, capped, undecided): no rows, counted apart from the skips. */
  noWinner: boolean;
  /** Why the record gave no rows (a skip reason), else null. */
  skipped: string | null;
}

/** The record's seed without a trailing `MIRROR` suffix, and whether the game is the mirrored variant (flag or suffix). */
function seedParts(rec: GateRecord): { baseSeed: string; mirror: boolean } {
  const suffixed = rec.seed.endsWith(MIRROR);
  return { baseSeed: suffixed ? rec.seed.slice(0, -MIRROR.length) : rec.seed, mirror: rec.mirror || suffixed };
}

/** Replays one record and returns its value rows, or why it gave none. */
export function extractValueRows(rec: GateRecord): ValueExtraction {
  const none = (over: Partial<ValueExtraction>): ValueExtraction => ({ rows: [], finished: 0, noWinner: false, skipped: null, ...over });
  if (!isSearchScenario(rec.scenarioId)) return none({ skipped: SKIP_SCENARIO });
  if (Object.values(rec.bots).some((b) => UNDECIDED_BOTS.has(b.id))) return none({ skipped: SKIP_SEAT });
  const winner = rec.result?.winner;
  if (rec.capped || !rec.result || winner === null || winner === undefined) return none({ noWinner: true });

  const { baseSeed, mirror } = seedParts(rec);
  const rows: ValueRow[] = [];
  const tracker = new PlayerTurnTracker();
  let finished = 0;
  const skipped = replayVerified(rec, ({ engine, state, attacker }) => {
    tracker.update(state);
    const k = tracker.endedTurn;
    const outcome = valueBoundary(k, !!state.result);
    if (outcome === 'finished') finished++;
    if (outcome !== 'row') return;
    rows.push({
      scenario: rec.scenarioId,
      game: rec.key,
      seed: rec.seed,
      baseSeed,
      mirror,
      turn: k as number,
      attackerWon: winner === attacker,
      features: valueFeatures(redactState(engine, state, attacker), attacker, engine),
    });
  });
  if (skipped !== null) return none({ skipped });
  return { rows, finished, noWinner: false, skipped: null };
}

/** The rows file written by the runner. */
export interface ValueOutput {
  featureNames: string[];
  rows: ValueRow[];
  excluded: { noWinner: number; finished: number; skipped: Record<string, number> };
  /** Games replayed and verified (decided, no skip). */
  games: number;
  /** Distinct `(scenario, baseSeed)` among the rows. */
  clusters: number;
  source: { dir: string; files: string[] };
}

/**
 * Extracts the rows of `records` in the order given (the first `limit` of them when `limit > 0`). Deterministic: rows in
 * record order, turn ascending, nothing time dependent.
 */
export function buildValueOutput(records: Iterable<GateRecord>, source: { dir: string; files: string[] }, limit = 0): ValueOutput {
  const rows: ValueRow[] = [];
  const skipped: Record<string, number> = {};
  let noWinner = 0;
  let finished = 0;
  let games = 0;
  let n = 0;
  for (const rec of records) {
    if (limit > 0 && n >= limit) break;
    n++;
    const out = extractValueRows(rec);
    finished += out.finished;
    if (out.noWinner) noWinner++;
    else if (out.skipped !== null) skipped[out.skipped] = (skipped[out.skipped] ?? 0) + 1;
    else games++;
    for (const r of out.rows) rows.push(r);
  }
  const clusters = new Set(rows.map((r) => `${r.scenario}\u0000${r.baseSeed}`)).size;
  return { featureNames: [...VALUE_FEATURE_NAMES], rows, excluded: { noWinner, finished, skipped }, games, clusters, source };
}
