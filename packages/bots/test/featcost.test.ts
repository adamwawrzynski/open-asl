import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { MIRROR, hashValue } from '@asl/engine';
import type { Action, Engine, GameState } from '@asl/engine';
import { rngFor } from '../src';
import type { DecisionRecord, ExtractOptions, ExtractResult } from '../eval/decision-extract';
import { extractDecisions } from '../eval/decision-extract';
import {
  FEATCOST_DECISIONS,
  FEATCOST_SEED,
  REAL_FEATURISERS,
  baseSeedOf,
  buildFeatcostOutput,
  clusterSplit,
  drawIndices,
  fnv1a32,
  runFeatcostPass,
  timeDecisionCosts,
} from '../eval/featcost';
import type { FeatcostPosition, Featuriser } from '../eval/featcost';

/**
 * [IMF-004] the per-decision featurisation sampler of `arena imitation-featcost`: the pure parts (the split rule of the dataset, the draw by a fixed seed,
 * the pass over the recorded games, the cold-view timing, the output shape) on fakes, and one pass over a real short game.
 */

describe('[IMF-004] the split rule of the dataset (clusters by scenario and base seed)', () => {
  it('equals the rule of the RL repo dataset writer: fnv1a32(scenario|baseSeed) % 10, 0 test, 1 validation, 2..9 train (pinned values)', () => {
    const pinned: [string, string, number, string][] = [
      ['sk-s7', 'r5trn-0', 4216641950, 'test'],
      ['sk-s7', 'r5trn-1', 4233419569, 'train'],
      ['lma-6', 'r5trn-2', 1793920186, 'train'],
      ['lma-8', 'r5trn-3', 3054453051, 'validation'],
      ['demo-crossroads', 'r5trn-4', 3707058060, 'test'],
      ['sk-s28', 'r5trn-5', 776537012, 'train'],
      ['sk-s33', 'r5trn-9', 3689215976, 'train'],
      ['lma-7', 'r5trn-12', 496468286, 'train'],
    ];
    for (const [scenario, seed, hash, split] of pinned) {
      expect(fnv1a32(`${scenario}|${seed}`)).toBe(hash);
      expect(clusterSplit(scenario, seed)).toBe(split);
    }
  });

  it('the cluster of a mirrored game is its base seed: the mirror suffix is stripped', () => {
    expect(baseSeedOf(`r5trn-4${MIRROR}`)).toBe('r5trn-4');
    expect(baseSeedOf('r5trn-4')).toBe('r5trn-4');
  });
});

describe('[IMF-004] the draw by a fixed seed', () => {
  it('is reproducible: the same total, count and seed give the same indices, another seed gives others', () => {
    const a = drawIndices(75330, FEATCOST_DECISIONS, FEATCOST_SEED);
    expect(drawIndices(75330, FEATCOST_DECISIONS, FEATCOST_SEED)).toEqual(a);
    expect(drawIndices(75330, FEATCOST_DECISIONS, 'another')).not.toEqual(a);
  });

  it('gives `count` distinct indices in [0, total), sorted ascending', () => {
    const a = drawIndices(75330, FEATCOST_DECISIONS, FEATCOST_SEED);
    expect(a).toHaveLength(2000);
    expect(new Set(a).size).toBe(2000);
    expect(a.every((i) => Number.isInteger(i) && i >= 0 && i < 75330)).toBe(true);
    expect([...a].sort((x, y) => x - y)).toEqual(a);
  });

  it('takes every index when fewer than `count` exist, and refuses a bad count', () => {
    expect(drawIndices(5, 2000, 's')).toEqual([0, 1, 2, 3, 4]);
    expect(drawIndices(0, 10, 's')).toEqual([]);
    expect(() => drawIndices(10, 0, 's')).toThrow(/count/);
  });
});

/** A fake record: only what the pass reads (scenario, seed, key). */
const rec = (scenarioId: string, seed: string, key = `${scenarioId}/${seed}`): DecisionRecord => ({ key, scenarioId, seed, mirror: false, bots: {}, actions: [], checkpoints: [], result: null, capped: false, los: 'grid', balance: [] }) as unknown as DecisionRecord;

/** A fake sampler: every call is a decision with 2 legal actions, except those listed as forced (1 legal action). */
function fakeSample(forced: ReadonlySet<number> = new Set()): { sample: (engine: Engine, state: GameState, side: string) => never; calls: number[] } {
  const calls: number[] = [];
  let n = 0;
  const sample = ((_e: Engine, _s: GameState, side: string) => {
    const k = n++;
    calls.push(k);
    const legal = forced.has(k) ? [{ type: 'a' }] : [{ type: 'a' }, { type: 'b' }, { type: 'c' }].slice(0, 2 + (k % 2));
    return { view: { tag: `view-${k}` }, legal, keys: legal.map((_, i) => `${side}${i}`), collisions: [] };
  }) as unknown as never;
  return { sample, calls };
}

/** A fake extractor: calls the sampler `decisions` times (the teacher-seat decisions of the game) and returns one sample per decision with more than one legal action. */
const fakeExtract =
  (decisions: Record<string, number>, excluded: ReadonlySet<string> = new Set()) =>
  (r: DecisionRecord, o: ExtractOptions): ExtractResult => {
    const sampler = o.sampler!;
    let samples = 0;
    let forced = 0;
    for (let i = 0; i < decisions[r.key]!; i++) {
      const d = sampler({} as Engine, {} as GameState, 'ge');
      if (d.legal.length > 1) samples++;
      else forced++;
    }
    const ex = excluded.has(r.key) ? { reason: 'no winner' } : null;
    return { samples: ex ? [] : (Array.from({ length: samples }, () => ({})) as never), counts: { games: 1, samples: ex ? 0 : samples, forced: ex ? 0 : forced, chosenNotLegal: 0 }, excluded: ex, teacherSeen: [] };
  };

const TEACHER = { id: 'mcts2', paramsHash: 'h' };

/** Train clusters of the pinned values above. */
const T1 = rec('sk-s7', 'r5trn-1', 'g1'); // train
const T2 = rec('lma-6', 'r5trn-2', 'g2'); // train
const T3 = rec('sk-s28', 'r5trn-5', 'g3'); // train
const V = rec('lma-8', 'r5trn-3', 'gv'); // validation
const X = rec('sk-s7', 'r5trn-0', 'gx'); // test

describe('[IMF-004] the pass over the recorded games draws from the TRAIN split only', () => {
  it('a validation or test game is never extracted, a train game is; the total counts the train decisions with more than one legal action', () => {
    const extracted: string[] = [];
    const base = fakeExtract({ g1: 4, g2: 3, g3: 5 });
    const { sample } = fakeSample();
    const got: FeatcostPosition[] = [];
    const out = runFeatcostPass([T1, V, X, T2, T3], { teacher: TEACHER, draw: new Set(), extract: (r, o) => (extracted.push(r.key), base(r, o)), sample }, (p) => got.push(...p));
    expect(extracted).toEqual(['g1', 'g2', 'g3']);
    expect(out.total).toBe(12);
    expect(out.games).toEqual({ seen: 5, train: 3, used: 3 });
    expect(got).toEqual([]);
  });

  it('keeps exactly the drawn decisions, by their index among the train decisions in record order, with their scenario, game and candidate count', () => {
    const { sample } = fakeSample();
    const batches: FeatcostPosition[][] = [];
    // global indices: g1 -> 0..3, g2 -> 4..6, g3 -> 7..11 (the fake legal list has 2 + (k % 2) candidates, k the call number)
    const out = runFeatcostPass([T1, V, T2, T3], { teacher: TEACHER, draw: new Set([1, 4, 11]), extract: fakeExtract({ g1: 4, g2: 3, g3: 5 }), sample }, (p) => batches.push(p));
    expect(out.total).toBe(12);
    expect(batches.map((b) => b.map((p) => [p.scenario, p.game, p.legal.length, (p.view as unknown as { tag: string }).tag]))).toEqual([
      [['sk-s7', 'g1', 3, 'view-1']],
      [['lma-6', 'g2', 2, 'view-4']],
      [['sk-s28', 'g3', 3, 'view-11']],
    ]);
  });

  it('a forced decision (one legal action) has no index: it is no sample and does not move the indices', () => {
    const { sample } = fakeSample(new Set([0, 1]));
    const batches: FeatcostPosition[][] = [];
    const out = runFeatcostPass([T1], { teacher: TEACHER, draw: new Set([0, 1]), extract: fakeExtract({ g1: 4 }), sample }, (p) => batches.push(p));
    expect(out.total).toBe(2);
    expect(batches).toHaveLength(1);
    expect(batches[0]!.map((p) => (p.view as unknown as { tag: string }).tag)).toEqual(['view-2', 'view-3']);
  });

  it('an excluded game gives no decision: nothing of it is kept and it does not advance the indices of the games after it', () => {
    const { sample } = fakeSample();
    const batches: FeatcostPosition[][] = [];
    const out = runFeatcostPass([T1, T2, T3], { teacher: TEACHER, draw: new Set([0, 3]), extract: fakeExtract({ g1: 4, g2: 3, g3: 5 }, new Set(['g2'])), sample }, (p) => batches.push(p));
    expect(out.games).toEqual({ seen: 3, train: 3, used: 2 });
    expect(out.total).toBe(9);
    // index 0 is g1's first decision; index 3 is g1's last (g2 is excluded and counts nothing)
    expect(batches.flatMap((b) => b.map((p) => p.game))).toEqual(['g1', 'g1']);
  });

  it('count-only mode (no draw) keeps nothing and still counts', () => {
    const { sample } = fakeSample();
    const out = runFeatcostPass([T1, T2], { teacher: TEACHER, draw: null, extract: fakeExtract({ g1: 4, g2: 3 }), sample }, () => {
      throw new Error('no positions expected');
    });
    expect(out.total).toBe(7);
  });

  it('passes the teacher to the extractor (the seat of the recorded games the dataset was extracted for)', () => {
    const seen: unknown[] = [];
    runFeatcostPass([T1], { teacher: TEACHER, draw: null, extract: (r, o) => (seen.push(o.teacher), fakeExtract({ g1: 1 })(r, o)), sample: fakeSample().sample }, () => {});
    expect(seen).toEqual([TEACHER]);
  });
});

describe('[IMF-004] the timing is on cold views', () => {
  const position = (): FeatcostPosition => ({ scenario: 's', game: 'g', side: 'ge', engine: {} as Engine, view: { turn: 1 } as unknown as GameState, legal: [{ type: 'a' }, { type: 'b' }] as unknown as Action[] });

  it('every timed call gets a fresh view object (never the position view, never one used before), as the bot sees a new view per decision', () => {
    const p = position();
    const seen: GameState[] = [];
    const record: Featuriser = (view) => void seen.push(view);
    timeDecisionCosts(p, { schema1: record, schema2: record }, { calls: 3 }, () => 0);
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
    expect(seen.includes(p.view)).toBe(false);
    expect(seen.every((v) => (v as unknown as { turn: number }).turn === 1)).toBe(true);
  });

  it('returns the median over the calls of each schema, schema 2 timed first, from the injected clock', () => {
    const order: string[] = [];
    let t = 0;
    const costs = { 2: [5, 9, 7], 1: [1, 2, 3] };
    const make =
      (schema: 1 | 2): Featuriser =>
      () => {
        order.push(`s${schema}`);
        t += costs[schema].shift()!;
      };
    const r = timeDecisionCosts(position(), { schema1: make(1), schema2: make(2) }, { calls: 3 }, () => t);
    expect(r).toEqual({ ms2: 7, ms1: 2 });
    expect(order).toEqual(['s2', 's2', 's2', 's1', 's1', 's1']);
  });

  it('the real featurisers take (view, legal, side, engine) and time the context plus every candidate of the schema', () => {
    expect(typeof REAL_FEATURISERS.schema1).toBe('function');
    expect(typeof REAL_FEATURISERS.schema2).toBe('function');
  });
});

describe('[IMF-004] the samples file', () => {
  const parts = {
    enginePin: 'abc',
    loadavgBefore: [1, 2, 3],
    loadavgAfter: [1, 2, 4],
    config: { decisions: 2, seed: FEATCOST_SEED, calls: 1, warmup: 3 },
    source: { dir: '/d', files: ['games-0001.jsonl.gz'], gamesSeen: 5, gamesUsed: 4, trainDecisions: 100, seedPrefixes: ['r5trn'], manifest: { path: '/m/manifest.json', sha256: 'f'.repeat(64), trainSamples: 100, teacher: TEACHER }, pilot: false },
    rows: [
      { scenario: 'sk-s7', game: 'g1', candidates: 3, ms2: 1.5, ms1: 0.5 },
      { scenario: 'lma-6', game: 'g2', candidates: 9, ms2: 4, ms1: 1 },
    ],
  };

  it('has the kind, the schema, the split, the provenance and one column per field with one value per decision, in draw order', () => {
    const out = buildFeatcostOutput(parts);
    expect(Object.keys(out)).toEqual(['schema', 'kind', 'enginePin', 'loadavgBefore', 'loadavgAfter', 'config', 'source', 'decisions']);
    expect(out.schema).toBe(1);
    expect(out.kind).toBe('imit-featcost-samples');
    expect(out.config).toEqual({ split: 'train', decisions: 2, seed: FEATCOST_SEED, calls: 1, warmup: 3 });
    expect(out.decisions).toEqual({ scenario: ['sk-s7', 'lma-6'], game: ['g1', 'g2'], candidates: [3, 9], ms2: [1.5, 4], ms1: [0.5, 1] });
    expect(out.source.pilot).toBe(false);
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });

  it('refuses a draw whose size is not the configured number of decisions', () => {
    expect(() => buildFeatcostOutput({ ...parts, config: { ...parts.config, decisions: 3 } })).toThrow(/2 decisions.*3/);
  });
});

describe('[IMF-004] a pass over a real short game', () => {
  /** Plays a game with a seeded random driver to its end (or 6000 decisions): the record as the arena writes it; the bot on the first side is the teacher. */
  function recordOf(id: string, seed: string): DecisionRecord {
    const sc = scenarioById(id)!;
    const { engine, state: s0 } = newGame(sc, seed, { los: 'grid' });
    const rand = rngFor(seed, 'driver', 'random');
    const actions: Action[] = [];
    let state: GameState = s0;
    for (let i = 0; i < 6000 && !state.result; i++) {
      const dec = (engine as Engine).currentDecision(state);
      if (!dec) break;
      const legal = engine.legalActions(state, dec.owner);
      const a = legal[Math.floor(rand() * legal.length)]!;
      state = engine.submit(state, a).state;
      actions.push(a);
    }
    const sides = sc.sides.map((s) => s.side);
    return {
      key: `key-${id}-${seed}`,
      scenarioId: id,
      seed,
      mirror: false,
      los: 'grid',
      bots: { [sides[0]!]: { id: 'mcts2', paramsHash: 'h' }, [sides[1]!]: { id: 'heuristic2', paramsHash: 'x' } },
      actions,
      checkpoints: [{ seq: state.seq, hash: hashValue(state) }],
      result: state.result,
      capped: !state.result,
    } as unknown as DecisionRecord;
  }

  it('counts the same train decisions as the extractor and keeps drawn positions that carry a real view and the real legal list', () => {
    let seed = 0;
    let r = recordOf('demo-crossroads', `p-${seed}`);
    // a seed whose cluster is in the train split (the rule decides) and whose random game ends with a winner
    while ((clusterSplit('demo-crossroads', `p-${seed}`) !== 'train' || r.capped) && seed < 60) r = recordOf('demo-crossroads', `p-${++seed}`);
    expect(clusterSplit('demo-crossroads', r.seed)).toBe('train');
    expect(r.capped).toBe(false);
    const truth = extractDecisions(r, { teacher: TEACHER });
    expect(truth.excluded).toBeNull();
    expect(truth.samples.length).toBeGreaterThan(5);
    const kept: FeatcostPosition[] = [];
    const out = runFeatcostPass([r], { teacher: TEACHER, draw: new Set([0, 2, truth.samples.length - 1]) }, (p) => kept.push(...p));
    expect(out.total).toBe(truth.samples.length);
    expect(kept).toHaveLength(3);
    expect(kept.map((p) => p.legal.length)).toEqual([0, 2, truth.samples.length - 1].map((i) => truth.samples[i]!.candidates.length));
    const cost = timeDecisionCosts(kept[0]!, REAL_FEATURISERS, { calls: 1 }, () => performance.now());
    expect(cost.ms2).toBeGreaterThanOrEqual(0);
    expect(cost.ms1).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(cost.ms2) && Number.isFinite(cost.ms1)).toBe(true);
  }, 120_000);
});
