/**
 * Per-decision featurisation sampler of the R5b experiment (IMF-004, the input of the RL repo's `arena imitation-featcost`): the pure parts. It takes
 * decisions from the recorded games of the R5 data play (`r5trn`), draws a fixed number of them (2000) by a fixed seed from the TRAIN split of the dataset
 * (the clusters by scenario and base seed, the rule of the dataset writer) and times, on each, the featurisation of one decision as the bot does it (the
 * context plus one candidate vector per legal action) with schema 2 and with schema 1, on COLD views: every timed call gets a fresh view object (the memos of
 * the schema 2 features are keyed by the view object, and the bot sees a new view per decision).
 *
 * The decisions are those of the dataset: the extractor of the dataset (`decision-extract.ts`, its teacher seat, its exclusions, its order) is run on each
 * train game with a sampler seam that keeps the positions of the drawn decisions, so a decision is a sample of the dataset, counted in dataset order. A game
 * the extractor excludes keeps nothing. The total of train decisions counted by the pass is the check against the dataset manifest (`runner`). The runner
 * is `featcost.eval.ts`.
 */
import type { Action, Engine, GameState, SideId } from '@asl/engine';
import { MIRROR } from '@asl/engine';
import { candidateFeatures, candidateFeaturesV2, contextFeatures, contextFeaturesV2, decisionSample } from '../src/imitation';
import { extractDecisions } from './decision-extract';
import type { DecisionRecord, ExtractOptions, ExtractResult, TeacherId } from './decision-extract';

/** The number of decisions of the IMF-004 measurement and the fixed seed of its draw. */
export const FEATCOST_DECISIONS = 2000;
export const FEATCOST_SEED = 'imf004-featcost';

export type SplitName = 'train' | 'validation' | 'test';

/** FNV-1a, 32 bit, over the UTF-8 bytes of `text` (the hash of the dataset's split rule, `value/split.ts` of the RL repo). */
export function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  for (const byte of Buffer.from(text, 'utf8')) {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** The split of a (scenario, baseSeed) cluster: `fnv1a32(scenario + '|' + baseSeed) % 10`, 0 is test, 1 is validation, 2..9 train (`clusterSplit` of the RL dataset writer). */
export function clusterSplit(scenario: string, baseSeed: string): SplitName {
  const r = fnv1a32(`${scenario}|${baseSeed}`) % 10;
  return r === 0 ? 'test' : r === 1 ? 'validation' : 'train';
}

/** The record's seed without a trailing `MIRROR` suffix: the cluster of a game and its mirrored twin. */
export const baseSeedOf = (seed: string): string => (seed.endsWith(MIRROR) ? seed.slice(0, -MIRROR.length) : seed);

/** mulberry32: a small seeded generator. */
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
 * `count` distinct indices of `[0, total)` drawn without replacement by a generator seeded from `seed` (a partial Fisher-Yates shuffle), sorted ascending;
 * every index when `total <= count`. The same arguments always give the same indices.
 */
export function drawIndices(total: number, count: number, seed: string): number[] {
  if (!Number.isInteger(count) || count < 1) throw new RangeError(`the count of decisions to draw must be a positive integer, got ${count}`);
  if (!Number.isInteger(total) || total < 0) throw new RangeError(`the total of decisions must be a non-negative integer, got ${total}`);
  if (total <= count) return Array.from({ length: total }, (_, i) => i);
  const rnd = mulberry32(fnv1a32(seed));
  const moved = new Map<number, number>(); // the shuffled array is virtual: only the swapped positions are held
  const at = (i: number): number => moved.get(i) ?? i;
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const j = i + Math.floor(rnd() * (total - i));
    const vj = at(j);
    moved.set(j, at(i));
    moved.set(i, vj);
    out.push(vj);
  }
  return out.sort((a, b) => a - b);
}

/** One decision of the draw: the deciding side's redacted view and the legal list of the true state (more than one action). */
export interface FeatcostPosition {
  scenario: string;
  /** The record's `key`. */
  game: string;
  side: SideId;
  engine: Engine;
  view: GameState;
  legal: Action[];
}

export interface PassGames {
  /** Records read. */
  seen: number;
  /** Records of the TRAIN split (extracted). */
  train: number;
  /** Train records the extractor used (not excluded). */
  used: number;
}

export interface PassResult {
  /** The train decisions with more than one legal action of the used games, in the dataset's order: the size of the train split of the dataset. */
  total: number;
  games: PassGames;
}

export interface PassOptions {
  teacher: TeacherId;
  /** The indices (among the train decisions in dataset order) to keep; `null` only counts. */
  draw: ReadonlySet<number> | null;
  /** Test seams: the extractor and the decision sampler (defaults: the dataset's own). */
  extract?: (rec: DecisionRecord, opts: ExtractOptions) => ExtractResult;
  sample?: typeof decisionSample;
}

/**
 * Walks `records` in the order given: a record whose cluster is not in the TRAIN split is not touched; a train record goes through the extractor of the
 * dataset, and when it is used, the positions of its drawn decisions are handed to `onGame` (in decision order, once per game that has any). A game the
 * extractor excludes contributes nothing, and does not move the indices of the games after it.
 */
export function runFeatcostPass(records: Iterable<DecisionRecord>, o: PassOptions, onGame: (positions: FeatcostPosition[]) => void): PassResult {
  const extract = o.extract ?? extractDecisions;
  const sample = o.sample ?? decisionSample;
  const games: PassGames = { seen: 0, train: 0, used: 0 };
  let total = 0;
  for (const rec of records) {
    games.seen++;
    if (clusterSplit(rec.scenarioId, baseSeedOf(rec.seed)) !== 'train') continue;
    games.train++;
    let local = 0;
    const kept: FeatcostPosition[] = [];
    const sampler: typeof decisionSample = (engine, state, side) => {
      const d = sample(engine, state, side);
      if (d.legal.length > 1) {
        if (o.draw !== null && o.draw.has(total + local)) kept.push({ scenario: rec.scenarioId, game: rec.key, side, engine, view: d.view, legal: d.legal });
        local++;
      }
      return d;
    };
    const out = extract(rec, { teacher: o.teacher, sampler });
    if (out.excluded !== null) continue;
    if (out.counts.samples !== local) throw new Error(`featcost: game ${rec.key}: the extractor made ${out.counts.samples} samples, the pass saw ${local} decisions with more than one legal action`);
    games.used++;
    total += local;
    if (kept.length > 0) onGame(kept);
  }
  return { total, games };
}

/** What a timed call featurises: the context and every candidate of `legal` with one schema. */
export type Featuriser = (view: GameState, legal: readonly Action[], side: SideId, engine: Engine) => void;
export interface Featurisers {
  schema1: Featuriser;
  schema2: Featuriser;
}

/** Schema 1 (the features of the R5 student) and schema 2, exactly what the bot computes for one decision. */
export const REAL_FEATURISERS: Featurisers = {
  schema1: (view, legal, side, engine) => {
    contextFeatures(view, side, engine);
    for (const a of legal) candidateFeatures(view, a, side, engine);
  },
  schema2: (view, legal, side, engine) => {
    contextFeaturesV2(view, side, engine);
    for (const a of legal) candidateFeaturesV2(view, a, side, engine);
  },
};

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};

/**
 * The milliseconds to featurise ONE decision with schema 2 and with schema 1 (schema 2 first): the median over `calls` calls, each on a fresh shallow copy
 * of the view (cold: the memos are keyed by the view object). `clock` returns milliseconds.
 */
export function timeDecisionCosts(p: FeatcostPosition, f: Featurisers, o: { calls: number }, clock: () => number): { ms2: number; ms1: number } {
  const once = (fn: Featuriser): number => {
    const view = { ...p.view };
    const t0 = clock();
    fn(view, p.legal, p.side, p.engine);
    return clock() - t0;
  };
  const run = (fn: Featuriser): number => median(Array.from({ length: o.calls }, () => once(fn)));
  const ms2 = run(f.schema2);
  const ms1 = run(f.schema1);
  return { ms2, ms1 };
}

export interface FeatcostRow {
  scenario: string;
  game: string;
  candidates: number;
  ms2: number;
  ms1: number;
}

export interface FeatcostOutput {
  schema: 1;
  kind: 'imit-featcost-samples';
  enginePin: string;
  loadavgBefore: number[];
  loadavgAfter: number[];
  config: { split: 'train'; decisions: number; seed: string; calls: number; warmup: number };
  source: {
    dir: string;
    files: string[];
    gamesSeen: number;
    gamesUsed: number;
    /** The train decisions the pass counted (the size of the train split of the dataset; for a pilot, of the games given). */
    trainDecisions: number;
    seedPrefixes: string[];
    /** The dataset manifest the teacher, the seed prefixes and the train count come from; its sha256 identifies the dataset. */
    manifest: { path: string; sha256: string; trainSamples: number; teacher: TeacherId };
    /** True for a pilot run (a few games, the count not checked against the manifest): NOT the IMF-004 measurement. */
    pilot: boolean;
  };
  /** One value per decision, in draw order (the order of the dataset). */
  decisions: { scenario: string[]; game: string[]; candidates: number[]; ms2: number[]; ms1: number[] };
}

/** The output object with its fixed key order; the number of rows must be the configured number of decisions. */
export function buildFeatcostOutput(parts: Omit<FeatcostOutput, 'schema' | 'kind' | 'decisions' | 'config'> & { config: Omit<FeatcostOutput['config'], 'split'>; rows: readonly FeatcostRow[] }): FeatcostOutput {
  if (parts.rows.length !== parts.config.decisions) throw new Error(`the samples hold ${parts.rows.length} decisions, config.decisions is ${parts.config.decisions}`);
  return {
    schema: 1,
    kind: 'imit-featcost-samples',
    enginePin: parts.enginePin,
    loadavgBefore: [...parts.loadavgBefore],
    loadavgAfter: [...parts.loadavgAfter],
    config: { split: 'train', decisions: parts.config.decisions, seed: parts.config.seed, calls: parts.config.calls, warmup: parts.config.warmup },
    source: { ...parts.source, files: [...parts.source.files], seedPrefixes: [...parts.source.seedPrefixes] },
    decisions: {
      scenario: parts.rows.map((r) => r.scenario),
      game: parts.rows.map((r) => r.game),
      candidates: parts.rows.map((r) => r.candidates),
      ms2: parts.rows.map((r) => r.ms2),
      ms1: parts.rows.map((r) => r.ms1),
    },
  };
}
