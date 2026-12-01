/**
 * Decision extractor of the imitation experiment (R5: IMD-003): the pure parts. It replays a recorded arena game with the
 * engine (the verified replay of the gate and value extractors: every action accepted, the checkpoint hashes, the result)
 * and writes one sample per decision of the TEACHER seat that had more than one legal action: the context and candidate
 * features of unit A (from the teacher's VIEW; the legal list comes from the TRUE state) and the index of the recorded
 * action in the legal list, found by `actionKey`. The output is separate from the value rows of `value-extract.ts`.
 * The dataset writer and reader are not here.
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { MIRROR } from '@asl/engine';
import type { SideId } from '@asl/engine';
import { SEARCH_SCENARIOS, isSearchScenario } from '../src/search/scenarios';
import { actionKey, candidateFeatures, candidateFeaturesV2, contextFeatures, contextFeaturesV2, decisionSample, isFeatureSchemaId } from '../src/imitation';
import type { CandidateFeatures, FeatureSchemaId } from '../src/imitation';
import { replayVerified } from './gate-extract';
import type { GateRecord } from './gate-extract';

/**
 * A record as the extractor reads it: a `GateRecord` whose seats also carry the `paramsHash` of the arena record (the gate reader
 * drops it; a `GateRecord` is assignable, its seats then have no hash and never match a teacher).
 */
export interface DecisionRecord extends Omit<GateRecord, 'bots'> {
  bots: Record<string, { id: string; paramsHash?: string }>;
}

/** The teacher: the bot id AND the params hash of its seat (every mcts2 budget and value model has the id `mcts2`). */
export interface TeacherId {
  id: string;
  paramsHash: string;
}

/** One (id, paramsHash) pair seen on a seat whose id is the teacher id. */
export interface TeacherSeen {
  id: string;
  paramsHash: string | null;
}

/** The sample of one teacher decision, the interface of the dataset writer. */
export interface DecisionRow {
  /** `contextFeatures` of the teacher's view, in `CONTEXT_FEATURE_NAMES` order. */
  context: number[];
  /** One entry per legal action, in the order of the legal list of the true state. */
  candidates: CandidateFeatures[];
  /** Index into `candidates` of the recorded action (found by `actionKey`). */
  chosen: number;
  meta: {
    scenario: string;
    /** The record's seed as recorded. */
    seed: string;
    /** The seed without a `MIRROR` suffix: the cluster of a game and its mirrored twin. */
    baseSeed: string;
    mirror: boolean;
    /** The game turn the decision was taken in. */
    turn: number;
    /** Position of the recorded action in the record's action list (0-based): unique within a game. */
    decisionIndex: number;
    side: string;
    actionType: string;
  };
}

/** The numbers of one record, as `counts` of `ExtractResult`. */
export interface GameCounts {
  /** Always 1: the record. */
  games: 1;
  samples: number;
  /** Teacher decisions with a single legal action (no sample). */
  forced: number;
  /** 1 when the game was excluded because a recorded action was not in the regenerated legal list. */
  chosenNotLegal: 0 | 1;
}

export interface ExtractResult {
  samples: DecisionRow[];
  counts: GameCounts;
  /** Why the game gave no samples (a game is excluded as a whole), else null. */
  excluded: { reason: string } | null;
  /** The (id, paramsHash) pairs on this record's seats whose id is the teacher id, sorted by hash (whatever the game's fate). */
  teacherSeen: TeacherSeen[];
}

/** The exclusion reasons (each counted under its own name); replay failures keep the reason of `replayVerified`. */
export const EXCLUDE_SCENARIO = 'not a search scenario';
export const EXCLUDE_SEAT = 'pass or random seat';
export const EXCLUDE_NO_TEACHER = 'no teacher seat';
export const EXCLUDE_PARAMS = 'teacher params mismatch';
export const EXCLUDE_BOTH_TEACHER = 'both seats teacher';
export const EXCLUDE_NO_WINNER = 'no winner';
export const EXCLUDE_CHECKPOINT = 'checkpoint mismatch';
export const EXCLUDE_NOT_LEGAL = 'chosen not legal';
export const EXCLUDE_KEY_COLLISION = 'key collision';

/** Bots whose games say nothing about play of a decided bot (the same set as VAL-004). */
const UNDECIDED_BOTS: ReadonlySet<string> = new Set(['random', 'pass']);

export interface ExtractOptions {
  /** The teacher seat is the seat whose recorded bot id AND `paramsHash` match. */
  teacher: TeacherId;
  /** Test seam: the decision sample function (default: unit A's `decisionSample`). */
  sampler?: typeof decisionSample;
  /**
   * The feature schema of the vectors (IMF-003): 1 (default, the R5 `contextFeatures` / `candidateFeatures`) or 2 (`contextFeaturesV2` /
   * `candidateFeaturesV2`). It changes the vectors and nothing else: the decisions, the chosen index, the metadata and the counts are those of the replay.
   */
  featureSchema?: FeatureSchemaId;
}

/** The feature functions of a schema; refuses a schema that is not 1 or 2 (`undefined` is 1). */
function featuresOf(schema: unknown): { context: typeof contextFeatures; candidate: typeof candidateFeatures } {
  if (schema !== undefined && !isFeatureSchemaId(schema)) throw new Error(`unknown feature schema ${JSON.stringify(schema)}: the extractor knows 1 and 2`);
  return schema === 2 ? { context: contextFeaturesV2, candidate: candidateFeaturesV2 } : { context: contextFeatures, candidate: candidateFeatures };
}

/** The record's seed without a trailing `MIRROR` suffix, and whether the game is the mirrored variant (flag or suffix). */
function seedParts(rec: DecisionRecord): { baseSeed: string; mirror: boolean } {
  const suffixed = rec.seed.endsWith(MIRROR);
  return { baseSeed: suffixed ? rec.seed.slice(0, -MIRROR.length) : rec.seed, mirror: rec.mirror || suffixed };
}

function excludedResult(reason: string, teacherSeen: TeacherSeen[]): ExtractResult {
  return { samples: [], counts: { games: 1, samples: 0, forced: 0, chosenNotLegal: reason === EXCLUDE_NOT_LEGAL ? 1 : 0 }, excluded: { reason }, teacherSeen };
}

/**
 * Replays one record and returns the samples of the decisions of the teacher seat (the seat whose bot id is `opts.teacherId`)
 * that had more than one legal action, or why the game gives none. Pure and deterministic.
 */
export function extractDecisions(rec: DecisionRecord, opts: ExtractOptions): ExtractResult {
  const features = featuresOf(opts.featureSchema);
  const seats = Object.entries(rec.bots);
  const sameId = seats.filter(([, b]) => b.id === opts.teacher.id);
  const teacherSeen: TeacherSeen[] = [...new Set(sameId.map(([, b]) => b.paramsHash ?? ''))].sort().map((h) => ({ id: opts.teacher.id, paramsHash: h === '' ? null : h }));
  const exclude = (reason: string): ExtractResult => excludedResult(reason, teacherSeen);
  if (!isSearchScenario(rec.scenarioId)) return exclude(EXCLUDE_SCENARIO);
  if (seats.some(([, b]) => UNDECIDED_BOTS.has(b.id))) return exclude(EXCLUDE_SEAT);
  if (sameId.length === 0) return exclude(EXCLUDE_NO_TEACHER);
  // The id alone does not tell the teacher (every mcts2 budget has the id mcts2): any seat with the id and another hash excludes the game.
  if (sameId.some(([, b]) => b.paramsHash !== opts.teacher.paramsHash)) return exclude(EXCLUDE_PARAMS);
  // Only one seat is learned from: a game of the teacher against itself (or against an identical spec) is not teacher against H2.
  if (sameId.length > 1) return exclude(EXCLUDE_BOTH_TEACHER);
  const teacherSides = new Set<SideId>(sameId.map(([s]) => s));
  const winner = rec.result?.winner;
  if (rec.capped || !rec.result || winner === null || winner === undefined) return exclude(EXCLUDE_NO_WINNER);

  const sampler = opts.sampler ?? decisionSample;
  const { baseSeed, mirror } = seedParts(rec);
  const samples: DecisionRow[] = [];
  let forced = 0;
  const found: { problem: string | null } = { problem: null };
  let index = -1; // replayVerified observes the state before action `index`, then the final state
  const replayed = replayVerified(rec, ({ engine, state }) => {
    index++;
    const action = rec.actions[index];
    if (found.problem !== null || action === undefined || !teacherSides.has(action.side)) return;
    const side = action.side;
    const d = sampler(engine, state, side);
    if (d.collisions.length > 0) {
      found.problem = EXCLUDE_KEY_COLLISION;
      return;
    }
    // Also for a forced decision: the recorded action must be the legal one, else the replay or the key is defective.
    const chosen = d.keys.indexOf(actionKey(action));
    if (chosen < 0) {
      found.problem = EXCLUDE_NOT_LEGAL;
      return;
    }
    if (d.legal.length === 1) {
      forced++;
      return;
    }
    samples.push({
      context: features.context(d.view, side, engine),
      candidates: d.legal.map((a) => features.candidate(d.view, a, side, engine)),
      chosen,
      meta: { scenario: rec.scenarioId, seed: rec.seed, baseSeed, mirror, turn: state.turn, decisionIndex: index, side, actionType: action.type },
    });
  });
  // A problem found while replaying wins over the verdict of the replay, which it usually causes (an illegal action is rejected next).
  if (found.problem !== null) return exclude(found.problem);
  if (replayed !== null) return exclude(replayed);
  return { samples, counts: { games: 1, samples: samples.length, forced, chosenNotLegal: 0 }, excluded: null, teacherSeen };
}

/** The numbers of a set of records (one scenario, or all). */
export interface ScenarioCounts {
  /** Records seen. */
  games: number;
  /** Records replayed, verified and extracted (not excluded). */
  used: number;
  samples: number;
  forced: number;
  /** Excluded records per reason, in first-seen order (only the reasons that occurred). */
  excluded: Record<string, number>;
}

export interface DecisionOutput {
  samples: DecisionRow[];
  /** Every (id, paramsHash) pair seen on seats with the teacher id, with the number of records, sorted by hash: the dataset manifest prints it. */
  teacherSeen: (TeacherSeen & { games: number })[];
  total: ScenarioCounts;
  /** Keys: the 14 `SEARCH_SCENARIOS` in their order (all present, zeros when not seen), then the other scenarios seen, sorted. */
  perScenario: Record<string, ScenarioCounts>;
}

const emptyCounts = (): ScenarioCounts => ({ games: 0, used: 0, samples: 0, forced: 0, excluded: {} });

/** Extracts `records` in the order given. Deterministic: samples in record order, decision order within a game. */
export function extractAll(records: Iterable<DecisionRecord>, opts: ExtractOptions): DecisionOutput {
  featuresOf(opts.featureSchema); // refused before any record is read, also for an empty list
  const samples: DecisionRow[] = [];
  const total = emptyCounts();
  const seen = new Map<string, ScenarioCounts>();
  const pairs = new Map<string, TeacherSeen & { games: number }>();
  for (const rec of records) {
    const out = extractDecisions(rec, opts);
    for (const t of out.teacherSeen) {
      const k = t.paramsHash ?? '';
      const p = pairs.get(k) ?? { ...t, games: 0 };
      p.games++;
      pairs.set(k, p);
    }
    let sc = seen.get(rec.scenarioId);
    if (!sc) seen.set(rec.scenarioId, (sc = emptyCounts()));
    for (const c of [total, sc]) {
      c.games++;
      if (out.excluded === null) {
        c.used++;
        c.samples += out.counts.samples;
        c.forced += out.counts.forced;
      } else {
        c.excluded[out.excluded.reason] = (c.excluded[out.excluded.reason] ?? 0) + 1;
      }
    }
    for (const s of out.samples) samples.push(s);
  }
  const perScenario: Record<string, ScenarioCounts> = {};
  const ids = [...SEARCH_SCENARIOS, ...[...seen.keys()].filter((id) => !isSearchScenario(id)).sort()];
  for (const id of ids) perScenario[id] = seen.get(id) ?? emptyCounts();
  const teacherSeen = [...pairs.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, p]) => p);
  return { samples, teacherSeen, total, perScenario };
}

/** Reads one gzip JSONL record file of the arena, keeping what the extractor needs (the seats with their `paramsHash`; the heavy fields are dropped). */
export function* readDecisionRecords(path: string): Generator<DecisionRecord> {
  const text = gunzipSync(readFileSync(path)).toString('utf8');
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const r = JSON.parse(line) as DecisionRecord & Record<string, unknown>;
    yield {
      key: r.key,
      scenarioId: r.scenarioId,
      seed: r.seed,
      mirror: r.mirror,
      los: r.los,
      balance: r.balance,
      bots: Object.fromEntries(Object.entries(r.bots).map(([s, b]) => [s, { id: b.id, paramsHash: b.paramsHash }])),
      actions: r.actions,
      checkpoints: r.checkpoints,
      result: r.result,
      capped: r.capped,
    };
  }
}
