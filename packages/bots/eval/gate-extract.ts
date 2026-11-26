/**
 * Replay extractor for the evaluation validity gate (EVL-003): the pure parts. It replays recorded arena games with the
 * engine (the same `newGame` path and seed the arena used, checked against the record's checkpoint hashes and result)
 * and observes `evaluate` for the attacker at the end of Player Turn 2 and 4. The runner is `gate-extract.eval.ts`.
 *
 * Player Turn k is the k-th (game turn, side to move) pair of the game, counted from the first non-setup state: turn 1 is
 * the first-moving side's first turn, 2 the other side's first turn, 3 the first side's second turn, 4 the other side's
 * second. Its end is observed at the first state of the next Player Turn (its Rally Phase, before any decision of it),
 * so a game that has a result by then, or never reaches that point, gives no row for k.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { newGame, scenarioById } from '@asl/content';
import { MIRROR, hashValue } from '@asl/engine';
import type { Action, Engine, GameState, SideId } from '@asl/engine';
import { redactState } from '@asl/rules';
import { evaluate } from '../src/search/eval';
import { isSearchScenario } from '../src/search/scenarios';
import { attackerOf } from '../test/harness';

/** The bots whose games count as "decided bots" (EVL-003); `random` and `pass` seats are excluded. */
const DECIDED_BOTS: ReadonlySet<string> = new Set(['heuristic', 'heuristic2']);

/** The Player Turns observed (spec: the end of Player Turn 2 and of Player Turn 4). */
export type GateTurn = 2 | 4;
const GATE_TURNS: ReadonlySet<number> = new Set([2, 4]);

/** The fields of an arena `GameRecord` the extractor reads (the heavy trajectory / events are dropped on reading). */
export interface GateRecord {
  key: string;
  scenarioId: string;
  seed: string;
  mirror: boolean;
  los: 'grid' | 'pixel';
  balance?: string[];
  bots: Record<string, { id: string }>;
  actions: Action[];
  checkpoints: { seq: number; hash: string }[];
  result: { winner: SideId | null; reason: string } | null;
  capped: boolean;
}

/** One observation, the interface of the RL repo's `arena search-gate`. */
export interface GateRow {
  scenario: string;
  /** The record's `key`: unique per (scenario, seed, mirror, bot pairing). */
  game: string;
  /** The record's seed: the cluster (scenario, seed) is the bootstrap unit of the gate, games sharing a seed are correlated. */
  seed: string;
  attackerWon: boolean;
  turn: GateTurn;
  value: number;
}

export interface Selection {
  selected: GateRecord[];
  /** Records dropped per reason. */
  dropped: Record<string, number>;
}

const DROP_SCENARIO = 'not a search scenario';
const DROP_BOTS = 'not a decided bot';
export const DROP_UNDECIDED = 'capped or undecided';
const DROP_CAP = 'over the per-scenario cap';

const isUndecided = (r: GateRecord): boolean => r.capped || !r.result || r.result.winner === null || r.result.winner === undefined;

/**
 * The games of the gate: search scenarios played by decided bots, with `perScenario` capping the games per scenario
 * (0 = no cap) in whole seeds: a scenario's games are grouped by seed, the seeds taken in ascending order, and a seed
 * whose games would exceed the cap ends the list (games of one seed, which are correlated, are never cut apart). Seeds
 * are still taken while fewer than `minSeeds` (the gate needs 12 per scenario) are kept, even over the cap, and always
 * at least one. The games without a winner among the kept ones are then dropped and counted under
 * `DROP_UNDECIDED`, so that the exclusion counts (`excludedOf`) and the rows share one scope: the capped games of
 * decided bots on search scenarios. Selected games come back in `key` order.
 */
export function selectRecords(records: Iterable<GateRecord>, perScenario = 0, minSeeds = 0): Selection {
  const dropped: Record<string, number> = {};
  const drop = (reason: string, n = 1): void => {
    dropped[reason] = (dropped[reason] ?? 0) + n;
  };
  const byScenario = new Map<string, GateRecord[]>();
  for (const r of records) {
    if (!isSearchScenario(r.scenarioId)) drop(DROP_SCENARIO);
    else if (!Object.values(r.bots).every((b) => DECIDED_BOTS.has(b.id))) drop(DROP_BOTS);
    else byScenario.set(r.scenarioId, [...(byScenario.get(r.scenarioId) ?? []), r]);
  }
  const selected: GateRecord[] = [];
  for (const games of byScenario.values()) {
    const bySeed = new Map<string, GateRecord[]>();
    for (const r of games) bySeed.set(r.seed, [...(bySeed.get(r.seed) ?? []), r]);
    const seeds = [...bySeed.keys()].sort();
    let taken = 0;
    let takenSeeds = 0;
    let full = false;
    for (const seed of seeds) {
      const group = bySeed.get(seed)!;
      if (!full && (perScenario <= 0 || taken + group.length <= perScenario || takenSeeds < Math.max(minSeeds, 1))) {
        taken += group.length;
        takenSeeds++;
        for (const r of group) {
          if (isUndecided(r)) drop(DROP_UNDECIDED);
          else selected.push(r);
        }
      } else {
        full = true;
        drop(DROP_CAP, group.length);
      }
    }
  }
  selected.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { selected, dropped };
}

/** What the extractor left out of the AUC, the `excluded` block of the rows file (EVL-003). */
export interface Excluded {
  /** Games without a winner (draws, capped, undecided) among the capped games of decided bots on search scenarios (one scope with the rows). */
  noWinner: number;
  /** Observation points (end of Player Turn 2 or 4) at which a replayed game was already finished (the same capped games as the rows; a LIMIT sample replays fewer). */
  finished: number;
}

export function excludedOf(dropped: Record<string, number>, finished: number): Excluded {
  return { noWinner: dropped[DROP_UNDECIDED] ?? 0, finished };
}

/** At the state that ends Player Turn `endedTurn` (null: none ended): an observation row, a finished position, or nothing. */
export function boundaryOutcome(endedTurn: number | null, finished: boolean): 'row' | 'finished' | 'none' {
  if (endedTurn === null || !GATE_TURNS.has(endedTurn)) return 'none';
  return finished ? 'finished' : 'row';
}

/**
 * Counts Player Turns while a game is fed to it state by state. `update` returns the number of the Player Turn the
 * state belongs to (0 during the setup); `endedTurn` is the number of the Player Turn that ended with the last
 * `update` (that state is the first of the next one), else null.
 */
export class PlayerTurnTracker {
  endedTurn: number | null = null;
  private count = 0;
  private key: string | null = null;

  update(state: GameState): number {
    this.endedTurn = null;
    if (state.phase === 'setup') return this.count;
    const key = `${state.turn}|${state.attacker}`;
    if (key !== this.key) {
      if (this.key !== null) this.endedTurn = this.count;
      this.key = key;
      this.count++;
    }
    return this.count;
  }
}

export interface Extraction {
  rows: GateRow[];
  /** Observation points at which the game was already finished (no row; counted in the report). */
  finished: number;
  /** Why the record gave no rows, else null. */
  skipped: string | null;
}

/** What `replayVerified` hands to its observer at every state of the replay (the initial one included). */
export interface ReplayContext {
  engine: Engine;
  state: GameState;
  /** The scenario attacker (`attackerOf`). */
  attacker: SideId;
}

/**
 * Replays a decided record with the engine, calling `observe` at every state (the initial one, then after each action),
 * and verifies the replay against the record (every action accepted, the checkpoint hashes, the result). Returns why the
 * record cannot be used (nothing it observed may then be kept), else null. Shared by the gate and the value extractor.
 */
export function replayVerified(rec: GateRecord, observe: (ctx: ReplayContext) => void): string | null {
  const winner = rec.result?.winner;
  if (!rec.result || winner === null || winner === undefined) return 'undecided';
  const base = scenarioById(rec.scenarioId);
  if (!base) return 'unknown scenario';
  if (rec.balance && rec.balance.length > 0) return 'balanced scenario';

  const attacker = attackerOf(base);
  // The arena plays the mirrored game on the seed plus the MIRROR suffix (`gameSeed` in the RL repo's record.ts).
  const { engine, state: initial } = newGame(base, rec.mirror ? rec.seed + MIRROR : rec.seed, { los: rec.los });
  const pending = new Map(rec.checkpoints.map((c) => [c.seq, c.hash]));

  let state = initial;
  observe({ engine, state, attacker });
  for (const a of rec.actions) {
    try {
      state = engine.submit(state, a).state;
    } catch {
      return 'action rejected';
    }
    const expected = pending.get(state.seq);
    if (expected !== undefined) {
      if (hashValue(state) !== expected) return 'checkpoint mismatch';
      pending.delete(state.seq);
    }
    observe({ engine, state, attacker });
  }
  if (pending.size > 0) return 'checkpoint mismatch';
  if (state.result?.winner !== winner || state.result.reason !== rec.result.reason) return 'result differs from the record';
  return null;
}

/**
 * Replays one record and returns its rows. The replay is verified against the record (every action accepted, the
 * checkpoint hashes, the result); a record that fails any of that yields no rows and a reason.
 */
export function extractRows(rec: GateRecord): Extraction {
  const winner = rec.result?.winner;
  const rows: GateRow[] = [];
  const tracker = new PlayerTurnTracker();
  let finished = 0;
  const skipped = replayVerified(rec, ({ engine, state, attacker }) => {
    tracker.update(state);
    const k = tracker.endedTurn;
    const outcome = boundaryOutcome(k, !!state.result);
    if (outcome === 'finished') finished++;
    if (outcome !== 'row') return;
    rows.push({
      scenario: rec.scenarioId,
      game: rec.key,
      seed: rec.seed,
      attackerWon: winner === attacker,
      turn: k as GateTurn,
      value: evaluate(redactState(engine, state, attacker), attacker, engine),
    });
  });
  if (skipped !== null) return { rows: [], finished: 0, skipped };
  return { rows, finished, skipped: null };
}

/** The `games-*.jsonl.gz` file names of `dir`, sorted (the order `readRecords` reads them in). */
export function recordFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => /^games-.*\.jsonl\.gz$/.test(f))
    .sort();
}

/** Reads one gzip JSONL record file (one gzip member per record is fine), heavy fields dropped. */
export function* readRecordFile(path: string): Generator<GateRecord> {
  const text = gunzipSync(readFileSync(path)).toString('utf8');
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const r = JSON.parse(line) as GateRecord & Record<string, unknown>;
    yield {
      key: r.key,
      scenarioId: r.scenarioId,
      seed: r.seed,
      mirror: r.mirror,
      los: r.los,
      balance: r.balance,
      bots: Object.fromEntries(Object.entries(r.bots).map(([s, b]) => [s, { id: b.id }])),
      actions: r.actions,
      checkpoints: r.checkpoints,
      result: r.result,
      capped: r.capped,
    };
  }
}

/** Reads the `games-*.jsonl.gz` files of `dir` (gzip JSONL, one gzip member per record is fine), heavy fields dropped. */
export function* readRecords(dir: string): Generator<GateRecord> {
  for (const f of recordFiles(dir)) yield* readRecordFile(join(dir, f));
}
