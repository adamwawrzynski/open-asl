/**
 * Replay extractor for the learned state value (VAL-004): the pure parts. It replays recorded arena games with the engine
 * (the same verified replay as the gate extractor: every action accepted, the checkpoint hashes, the result) and writes
 * one row per Player Turn end: the feature vector of the attacker's view at the first state of the next Player Turn
 * (before any decision of it, exactly where the gate observes) and the label, whether the scenario attacker won.
 * The runner is `value-extract.eval.ts`.
 */
import { join } from 'node:path';
import { MIRROR } from '@asl/engine';
import { redactState } from '@asl/rules';
import { SEARCH_SCENARIOS, isSearchScenario } from '../src/search/scenarios';
import { VALUE_FEATURE_NAMES, valueFeatures } from '../src/search/value';
import { PlayerTurnTracker, readRecordFile, recordFiles, replayVerified } from './gate-extract';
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

/** The numbers of one scenario; `games` is defined as in `ValueOutput`. */
export interface ScenarioNumbers {
  games: number;
  rows: number;
  /** Distinct `baseSeed` among the scenario's rows. */
  clusters: number;
  noWinner: number;
  finished: number;
  skipped: Record<string, number>;
}

/** The rows file written by the runner. */
export interface ValueOutput {
  featureNames: string[];
  rows: ValueRow[];
  excluded: { noWinner: number; finished: number; skipped: Record<string, number> };
  /** Games replayed and verified (decided, no skip), whether or not they gave rows. */
  games: number;
  /** Distinct `(scenario, baseSeed)` among the rows. */
  clusters: number;
  /**
   * The same numbers per scenario (VAL-004). Keys: the 14 `SEARCH_SCENARIOS` in their order (all present, zeros when not
   * seen), then the other scenarios seen, sorted. `games` (verified, decided), `rows`, `noWinner`, `finished` and `skipped`
   * sum over the scenarios to `games`, `rows.length` and `excluded`, and `clusters` to the global `clusters`.
   */
  perScenario: Record<string, ScenarioNumbers>;
  source: { dir: string; files: string[] };
}

/** `LIMIT` env value: empty or missing is 0 (no limit); anything but a non-negative integer is an error. */
export function parseLimit(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 0;
  if (!/^\d+$/.test(raw)) throw new Error(`LIMIT must be a non-negative integer (0 = all), got ${JSON.stringify(raw)}`);
  return Number(raw);
}

/**
 * Reads the records of `dir` in file order, pushing each file's name onto `files` when it is first reached, so that after a
 * run stopped early `files` holds only the files actually read.
 */
export function* readRecordsListing(dir: string, files: string[]): Generator<GateRecord> {
  for (const f of recordFiles(dir)) {
    files.push(f);
    yield* readRecordFile(join(dir, f));
  }
}

/**
 * Extracts the rows of `records` in the order given (the first `limit` of them when `limit > 0`). Deterministic: rows in
 * record order, turn ascending, nothing time dependent.
 */
export function buildValueOutput(records: Iterable<GateRecord>, source: { dir: string; files: string[] }, limit = 0): ValueOutput {
  const rows: ValueRow[] = [];
  const skipped: Record<string, number> = {};
  const seen = new Map<string, ScenarioNumbers>();
  const seeds = new Map<string, Set<string>>();
  const numbers = (id: string): ScenarioNumbers => {
    let n = seen.get(id);
    if (!n) seen.set(id, (n = { games: 0, rows: 0, clusters: 0, noWinner: 0, finished: 0, skipped: {} }));
    return n;
  };
  let noWinner = 0;
  let finished = 0;
  let games = 0;
  let n = 0;
  for (const rec of records) {
    n++;
    const out = extractValueRows(rec);
    const sc = numbers(rec.scenarioId);
    finished += out.finished;
    sc.finished += out.finished;
    if (out.noWinner) {
      noWinner++;
      sc.noWinner++;
    } else if (out.skipped !== null) {
      skipped[out.skipped] = (skipped[out.skipped] ?? 0) + 1;
      sc.skipped[out.skipped] = (sc.skipped[out.skipped] ?? 0) + 1;
    } else {
      games++;
      sc.games++;
    }
    for (const r of out.rows) {
      rows.push(r);
      sc.rows++;
      let set = seeds.get(r.scenario);
      if (!set) seeds.set(r.scenario, (set = new Set()));
      set.add(r.baseSeed);
    }
    if (limit > 0 && n >= limit) break;
  }
  const perScenario: Record<string, ScenarioNumbers> = {};
  const ids = [...SEARCH_SCENARIOS, ...[...seen.keys()].filter((id) => !isSearchScenario(id)).sort()];
  for (const id of ids) {
    const sc = seen.get(id) ?? { games: 0, rows: 0, clusters: 0, noWinner: 0, finished: 0, skipped: {} };
    perScenario[id] = { ...sc, clusters: seeds.get(id)?.size ?? 0 };
  }
  const clusters = Object.values(perScenario).reduce((a, x) => a + x.clusters, 0);
  return { featureNames: [...VALUE_FEATURE_NAMES], rows, excluded: { noWinner, finished, skipped }, games, clusters, perScenario, source };
}
