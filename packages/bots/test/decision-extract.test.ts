import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { MIRROR, hashValue } from '@asl/engine';
import type { Action, Engine, GameState } from '@asl/engine';
import { redactState } from '@asl/rules';
import { rngFor } from '../src';
import { CONTEXT_FEATURE_NAMES, CANDIDATE_FEATURE_NAMES, CANDIDATE_FEATURE_NAMES_V2, CONTEXT_FEATURE_NAMES_V2, actionKey, candidateFeatures, candidateFeaturesV2, contextFeatures, contextFeaturesV2, decisionSample } from '../src/imitation';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { DecisionRecord } from '../eval/decision-extract';
import {
  EXCLUDE_CHECKPOINT,
  EXCLUDE_KEY_COLLISION,
  EXCLUDE_NOT_LEGAL,
  EXCLUDE_NO_TEACHER,
  EXCLUDE_NO_WINNER,
  EXCLUDE_SCENARIO,
  EXCLUDE_SEAT,
  EXCLUDE_BOTH_TEACHER,
  EXCLUDE_PARAMS,
  extractAll,
  extractDecisions,
  readDecisionRecords,
} from '../eval/decision-extract';

/** Plays a game with a seeded random driver to its end and keeps every state (the harness of the R4 value tests). */
function playRandom(id: string, seed: string, mirror = false, cap = 4000): { engine: Engine; states: GameState[]; actions: Action[] } {
  const sc = scenarioById(id)!;
  const { engine, state: s0 } = newGame(sc, mirror ? seed + MIRROR : seed, { los: 'grid' });
  const rand = rngFor(seed, 'driver', 'random');
  const states = [s0];
  const actions: Action[] = [];
  let state = s0;
  for (let i = 0; i < cap && !state.result; i++) {
    const dec = engine.currentDecision(state);
    if (!dec) break;
    const legal = engine.legalActions(state, dec.owner);
    const a = legal[Math.floor(rand() * legal.length)]!;
    state = engine.submit(state, a).state;
    actions.push(a);
    states.push(state);
  }
  return { engine, states, actions };
}

/** A record as the arena writes it: the seat of `sides[0]` is labelled `teacher` and the other `heuristic2`, the game is played by the seeded random driver. */
function recordOf(id: string, seed: string, over: Partial<DecisionRecord> = {}): { rec: DecisionRecord; engine: Engine; states: GameState[]; sides: string[] } {
  const mirror = over.mirror ?? false;
  const { engine, states, actions } = playRandom(id, seed, mirror);
  const last = states[states.length - 1]!;
  const sides = scenarioById(id)!.sides.map((s) => s.side);
  const rec: DecisionRecord = {
    key: `key-${id}-${seed}-${mirror ? 'm' : 'p'}`,
    scenarioId: id,
    seed,
    mirror,
    los: 'grid',
    bots: { [sides[0]!]: { id: 'teacher', paramsHash: 'h-teacher' }, [sides[1]!]: { id: 'heuristic2', paramsHash: 'h-h2' } },
    actions,
    checkpoints: [{ seq: last.seq, hash: hashValue(last) }],
    result: last.result,
    capped: !last.result,
    ...over,
  };
  return { rec, engine, states, sides };
}

const OPTS = { teacher: { id: 'teacher', paramsHash: 'h-teacher' } };
const REASONS = [EXCLUDE_BOTH_TEACHER, EXCLUDE_PARAMS, EXCLUDE_SCENARIO, EXCLUDE_SEAT, EXCLUDE_NO_TEACHER, EXCLUDE_NO_WINNER, EXCLUDE_CHECKPOINT, EXCLUDE_NOT_LEGAL, EXCLUDE_KEY_COLLISION];

describe('[IMD-003] one sample per non-forced teacher decision', () => {
  const { rec, engine, states, sides } = recordOf('sk-s7', 'imd3-a');
  const teacher = sides[0]!;
  // The oracle: every teacher action of the played game with its legal list, taken from the true state before the action.
  const oracle = rec.actions.map((a, i) => ({ i, a, legal: engine.legalActions(states[i]!, a.side) })).filter((x) => x.a.side === teacher);

  it('[IMD-003] the game is decided and holds forced and non-forced teacher decisions (the test is meaningful)', () => {
    expect(rec.result?.winner).toBeTruthy();
    expect(oracle.filter((x) => x.legal.length === 1).length).toBeGreaterThan(0);
    expect(oracle.filter((x) => x.legal.length > 1).length).toBeGreaterThan(10);
  });

  it('[IMD-003] yields exactly the non-forced teacher decisions, each with the recorded action index in its legal list, and counts the forced ones', () => {
    const out = extractDecisions(rec, OPTS);
    expect(out.excluded).toBeNull();
    const multi = oracle.filter((x) => x.legal.length > 1);
    expect(out.samples).toHaveLength(multi.length);
    expect(out.counts).toEqual({ games: 1, samples: multi.length, forced: oracle.length - multi.length, chosenNotLegal: 0 });
    out.samples.forEach((s, j) => {
      const o = multi[j]!;
      expect(s.candidates).toHaveLength(o.legal.length);
      expect(s.chosen).toBe(o.legal.findIndex((l) => actionKey(l) === actionKey(o.a)));
      expect(s.chosen).toBeGreaterThanOrEqual(0);
      expect(actionKey(o.legal[s.chosen]!)).toBe(actionKey(o.a));
      expect(s.meta).toEqual({
        scenario: 'sk-s7',
        seed: 'imd3-a',
        baseSeed: 'imd3-a',
        mirror: false,
        turn: states[o.i]!.turn,
        decisionIndex: o.i,
        side: teacher,
        actionType: o.a.type,
      });
    });
  });

  it('[IMD-003] the features are those of unit A: context and candidates of the teacher view, the legal list of the true state', () => {
    const out = extractDecisions(rec, OPTS);
    const multi = oracle.filter((x) => x.legal.length > 1);
    out.samples.forEach((s, j) => {
      const o = multi[j]!;
      const d = decisionSample(engine, states[o.i]!, teacher);
      expect(s.context).toEqual(contextFeatures(d.view, teacher, engine));
      expect(s.context).toHaveLength(CONTEXT_FEATURE_NAMES.length);
      expect(s.candidates).toEqual(d.legal.map((a) => candidateFeatures(d.view, a, teacher, engine)));
      for (const c of s.candidates) expect(c.numeric).toHaveLength(CANDIDATE_FEATURE_NAMES.length);
    });
  });

  it('[IMD-003] a mirrored record carries the mirror flag and the base seed without the suffix', () => {
    const m = recordOf('sk-s7', 'imd3-m', { mirror: true });
    const out = extractDecisions(m.rec, OPTS);
    expect(out.excluded).toBeNull();
    expect(out.samples.length).toBeGreaterThan(0);
    for (const s of out.samples) expect(s.meta).toMatchObject({ seed: 'imd3-m', baseSeed: 'imd3-m', mirror: true });
  });
});

describe('[IMD-003] only the teacher seat', () => {
  const { rec, sides } = recordOf('sk-s7', 'imd3-b');

  it('[IMD-003] no sample comes from the other seat, and the two labellings split the decisions of the game', () => {
    const a = extractDecisions(rec, OPTS);
    const flipped: DecisionRecord = { ...rec, bots: { [sides[0]!]: { id: 'heuristic2', paramsHash: 'h-h2' }, [sides[1]!]: { id: 'teacher', paramsHash: 'h-teacher' } } };
    const b = extractDecisions(flipped, OPTS);
    expect(a.samples.length).toBeGreaterThan(0);
    expect(b.samples.length).toBeGreaterThan(0);
    expect(new Set(a.samples.map((s) => s.meta.side))).toEqual(new Set([sides[0]]));
    expect(new Set(b.samples.map((s) => s.meta.side))).toEqual(new Set([sides[1]]));
    const ia = new Set(a.samples.map((s) => s.meta.decisionIndex));
    for (const s of b.samples) expect(ia.has(s.meta.decisionIndex)).toBe(false);
    // together they are every decision of the game with more than one legal action
    expect(a.counts.samples + b.counts.samples + a.counts.forced + b.counts.forced).toBe(rec.actions.length);
  });

  it('[IMD-003] a record without the teacher seat is excluded under its own reason', () => {
    const out = extractDecisions(rec, { teacher: { id: 'nobody', paramsHash: 'h-teacher' } });
    expect(out.samples).toEqual([]);
    expect(out.excluded).toEqual({ reason: EXCLUDE_NO_TEACHER });
    expect(out.counts).toEqual({ games: 1, samples: 0, forced: 0, chosenNotLegal: 0 });
  });
});

describe('[IMD-003] a recorded action that is not legal excludes the game', () => {
  const { rec, sides } = recordOf('sk-s7', 'imd3-c');
  const teacher = sides[0]!;
  // A teacher action in the middle of the game with several legal actions, and one with a single legal action (forced).
  const { engine, states } = recordOf('sk-s7', 'imd3-c');
  const teacherAt = rec.actions.map((a, i) => ({ a, i, n: engine.legalActions(states[i]!, a.side).length })).filter((x) => x.a.side === teacher && x.i > 40);
  const multi = teacherAt.find((x) => x.n > 1)!.i;
  const forcedAt = teacherAt.find((x) => x.n === 1)!.i;

  it.each([
    ['a non-forced', multi],
    ['a forced', forcedAt],
  ])('[IMD-003] a tampered teacher action (%s decision) gives chosen not legal, counted once, and no samples at all (also none from the decisions before it)', (_n, at) => {
    expect(at).toBeGreaterThan(40);
    const actions = rec.actions.map((a, i) => (i === at ? ({ ...a, type: 'illegal.tampered' } as Action) : a));
    const out = extractDecisions({ ...rec, actions }, OPTS);
    expect(out.samples).toEqual([]);
    expect(out.excluded).toEqual({ reason: EXCLUDE_NOT_LEGAL });
    expect(out.counts).toEqual({ games: 1, samples: 0, forced: 0, chosenNotLegal: 1 });
  });

  it('[IMD-003] a tampered action of the other seat is a rejected replay, not a chosen-not-legal count', () => {
    const j = rec.actions.findIndex((a, i) => i > 40 && a.side !== teacher);
    const actions = rec.actions.map((a, i) => (i === j ? ({ ...a, type: 'illegal.tampered' } as Action) : a));
    const out = extractDecisions({ ...rec, actions }, OPTS);
    expect(out.samples).toEqual([]);
    expect(out.excluded?.reason).toBe('action rejected');
    expect(out.counts.chosenNotLegal).toBe(0);
  });

  it('[IMD-003] a legal list with a key collision excludes the game under reason key collision', () => {
    const sampler: typeof decisionSample = (e, s, side) => {
      const d = decisionSample(e, s, side);
      if (d.legal.length < 2) return d;
      return { ...d, legal: [...d.legal, d.legal[0]!], keys: [...d.keys, d.keys[0]!], collisions: [0, d.legal.length] };
    };
    const out = extractDecisions(rec, { ...OPTS, sampler });
    expect(out.samples).toEqual([]);
    expect(out.excluded).toEqual({ reason: EXCLUDE_KEY_COLLISION });
    expect(out.counts).toEqual({ games: 1, samples: 0, forced: 0, chosenNotLegal: 0 });
  });
});

describe('[IMD-003] exclusions are counted under their own reason', () => {
  const { rec, sides } = recordOf('sk-s7', 'imd3-d');
  const withBots = (a: string, b: string): DecisionRecord => ({ ...rec, bots: { [sides[0]!]: { id: a, paramsHash: `h-${a}` }, [sides[1]!]: { id: b, paramsHash: `h-${b}` } } });
  const cases: [string, DecisionRecord, string][] = [
    ['pass seat', withBots('teacher', 'pass'), EXCLUDE_SEAT],
    ['random seat', withBots('random', 'teacher'), EXCLUDE_SEAT],
    ['scenario outside the 14', { ...rec, scenarioId: 'sk-s17' }, EXCLUDE_SCENARIO],
    ['draw', { ...rec, result: { winner: null, reason: 'draw' } } as DecisionRecord, EXCLUDE_NO_WINNER],
    ['capped', { ...rec, result: null, capped: true }, EXCLUDE_NO_WINNER],
    ['mismatching checkpoint', { ...rec, checkpoints: [{ seq: rec.checkpoints[0]!.seq, hash: 'deadbeef' }] }, EXCLUDE_CHECKPOINT],
  ];

  it.each(cases)('[IMD-003] %s: no samples, the reason is its own', (_name, r, reason) => {
    const out = extractDecisions(r, OPTS);
    expect(out.samples).toEqual([]);
    expect(out.excluded).toEqual({ reason });
    expect(out.counts.samples).toBe(0);
    expect(out.counts.forced).toBe(0);
  });

  it('[IMD-003] the aggregate counts games, samples, forced and every reason apart, per scenario and in total', () => {
    const good = extractDecisions(rec, OPTS);
    const records = [rec, ...cases.map((c) => c[1])];
    const agg = extractAll(records, OPTS);
    expect(agg.total.games).toBe(records.length);
    expect(agg.total.used).toBe(1);
    expect(agg.total.samples).toBe(good.counts.samples);
    expect(agg.total.forced).toBe(good.counts.forced);
    expect(agg.total.excluded).toEqual({
      [EXCLUDE_SEAT]: 2,
      [EXCLUDE_SCENARIO]: 1,
      [EXCLUDE_NO_WINNER]: 2,
      [EXCLUDE_CHECKPOINT]: 1,
    });
    expect(agg.samples).toHaveLength(good.samples.length);
    expect(agg.perScenario['sk-s7']).toMatchObject({ games: 6, used: 1, samples: good.counts.samples });
    expect(agg.perScenario['sk-s17']).toMatchObject({ games: 1, used: 0 });
    // the 14 search scenarios are all present, in their order, then the others seen
    expect(Object.keys(agg.perScenario).slice(0, 3)).toEqual(['sk-s7', 'sk-s8', 'sk-s19']);
    expect(Object.keys(agg.perScenario)).toHaveLength(15);
    // the per-scenario numbers sum to the total
    const sum = (f: (c: (typeof agg.total)) => number): number => Object.values(agg.perScenario).reduce((a, c) => a + f(c), 0);
    expect(sum((c) => c.games)).toBe(agg.total.games);
    expect(sum((c) => c.samples)).toBe(agg.total.samples);
    expect(sum((c) => c.forced)).toBe(agg.total.forced);
    expect(sum((c) => Object.values(c.excluded).reduce((a, b) => a + b, 0))).toBe(Object.values(agg.total.excluded).reduce((a, b) => a + b, 0));
  });

  it('[IMD-003] chosen not legal and key collision are counted in the aggregate under their reasons', () => {
    const at = rec.actions.findIndex((a, i) => i > 60 && a.side === sides[0]);
    const bad = { ...rec, actions: rec.actions.map((a, i) => (i === at ? ({ ...a, type: 'illegal.tampered' } as Action) : a)) };
    const agg = extractAll([bad, rec], OPTS);
    expect(agg.total.excluded).toEqual({ [EXCLUDE_NOT_LEGAL]: 1 });
    expect(agg.total.used).toBe(1);
  });

  it('[IMD-003] every reason constant is distinct', () => {
    expect(new Set(REASONS).size).toBe(REASONS.length);
    expect(EXCLUDE_NOT_LEGAL).toBe('chosen not legal');
    expect(EXCLUDE_CHECKPOINT).toBe('checkpoint mismatch');
    expect(EXCLUDE_KEY_COLLISION).toBe('key collision');
  });
});

describe('[IMD-003] determinism', () => {
  it('[IMD-003] the same records extracted twice serialise byte-identically (the single game and the aggregate)', () => {
    const a = recordOf('sk-s7', 'imd3-e').rec;
    const b = recordOf('lma-10', 's15', { mirror: true }).rec;
    const one = JSON.stringify(extractDecisions(a, OPTS));
    expect(JSON.stringify(extractDecisions(a, OPTS))).toBe(one);
    const first = JSON.stringify(extractAll([a, b], OPTS));
    const second = JSON.stringify(extractAll([a, b], OPTS));
    expect(second).toBe(first);
    expect(first.length).toBeGreaterThan(1000);
  });
});

describe('[IMD-003] who the teacher is: both seats, and the params hash', () => {
  const { rec, sides } = recordOf('sk-s7', 'imd3-f');
  const bots = (a: [string, string | undefined], b: [string, string | undefined]): DecisionRecord => ({
    ...rec,
    bots: { [sides[0]!]: { id: a[0], paramsHash: a[1] }, [sides[1]!]: { id: b[0], paramsHash: b[1] } },
  });

  it('[IMD-003] a game in which both seats are the teacher (same id and hash) is excluded under both seats teacher: no samples, no opponent decisions learned', () => {
    const out = extractDecisions(bots(['teacher', 'h-teacher'], ['teacher', 'h-teacher']), OPTS);
    expect(out.samples).toEqual([]);
    expect(out.excluded).toEqual({ reason: EXCLUDE_BOTH_TEACHER });
    expect(out.counts).toEqual({ games: 1, samples: 0, forced: 0, chosenNotLegal: 0 });
    expect(out.teacherSeen).toEqual([{ id: 'teacher', paramsHash: 'h-teacher' }]);
  });

  it('[IMD-003] the right id and hash gives samples, and the pairs seen hold that one pair', () => {
    const out = extractDecisions(rec, OPTS);
    expect(out.excluded).toBeNull();
    expect(out.samples.length).toBeGreaterThan(0);
    expect(out.teacherSeen).toEqual([{ id: 'teacher', paramsHash: 'h-teacher' }]);
  });

  it('[IMD-003] the teacher id with another params hash is excluded under teacher params mismatch, and the pair seen is listed', () => {
    const out = extractDecisions(bots(['teacher', 'h-other'], ['heuristic2', 'h-h2']), OPTS);
    expect(out.samples).toEqual([]);
    expect(out.excluded).toEqual({ reason: EXCLUDE_PARAMS });
    expect(out.teacherSeen).toEqual([{ id: 'teacher', paramsHash: 'h-other' }]);
    // a record without any hash is a mismatch too
    expect(extractDecisions(bots(['teacher', undefined], ['heuristic2', 'h-h2']), OPTS).excluded).toEqual({ reason: EXCLUDE_PARAMS });
  });

  it('[IMD-003] the teacher against the same id with other params (mcts2 at another budget) is excluded as a params mismatch, not learned from either seat', () => {
    const out = extractDecisions(bots(['teacher', 'h-teacher'], ['teacher', 'h-other']), OPTS);
    expect(out.samples).toEqual([]);
    expect(out.excluded).toEqual({ reason: EXCLUDE_PARAMS });
    expect(out.teacherSeen).toEqual([
      { id: 'teacher', paramsHash: 'h-other' },
      { id: 'teacher', paramsHash: 'h-teacher' },
    ]);
  });

  it('[IMD-003] the aggregate lists every (id, paramsHash) pair seen on seats with the teacher id, with the number of games, and counts the new reasons', () => {
    const records = [rec, bots(['teacher', 'h-other'], ['heuristic2', 'h-h2']), bots(['teacher', 'h-teacher'], ['teacher', 'h-teacher']), bots(['heuristic2', 'h-h2'], ['pass', 'h-pass'])];
    const agg = extractAll(records, OPTS);
    expect(agg.teacherSeen).toEqual([
      { id: 'teacher', paramsHash: 'h-other', games: 1 },
      { id: 'teacher', paramsHash: 'h-teacher', games: 2 },
    ]);
    expect(agg.total.used).toBe(1);
    expect(agg.total.excluded).toEqual({ [EXCLUDE_PARAMS]: 1, [EXCLUDE_BOTH_TEACHER]: 1, [EXCLUDE_SEAT]: 1 });
  });

  it('[IMD-003] the reader keeps the params hash of each seat (the gate reader drops it)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imd3-'));
    try {
      const raw = { ...rec, bots: { [sides[0]!]: { id: 'teacher', version: '1', name: 'T', paramsHash: 'h-teacher', params: { a: 1 } }, [sides[1]!]: { id: 'heuristic2', paramsHash: 'h-h2' } }, trajectory: [1, 2, 3] };
      const file = join(dir, 'games-0001.jsonl.gz');
      writeFileSync(file, gzipSync(JSON.stringify(raw) + '\n'));
      const [r] = [...readDecisionRecords(file)];
      expect(r!.bots).toEqual({ [sides[0]!]: { id: 'teacher', paramsHash: 'h-teacher' }, [sides[1]!]: { id: 'heuristic2', paramsHash: 'h-h2' } });
      expect(r!.actions).toEqual(rec.actions);
      expect(extractDecisions(r!, OPTS).excluded).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('[IMF-003] the feature schema is a parameter of the extractor', () => {
  const { rec, engine, states, sides } = recordOf('sk-s7', 'imf3-a');
  const teacher = sides[0]!;
  const multi = rec.actions.map((a, i) => ({ i, a })).filter((x) => x.a.side === teacher && engine.legalActions(states[x.i]!, teacher).length > 1);

  it('[IMF-003] with no schema and with schema 1 the samples are the R5 ones, byte for byte (JSON)', () => {
    const none = JSON.stringify(extractDecisions(rec, OPTS));
    expect(JSON.stringify(extractDecisions(rec, { ...OPTS, featureSchema: 1 }))).toBe(none);
    expect(none.length).toBeGreaterThan(1000);
  });

  it('[IMF-003] schema 2 gives the vectors of contextFeaturesV2 and candidateFeaturesV2 of the same view and legal list, of the schema 2 sizes', () => {
    const out = extractDecisions(rec, { ...OPTS, featureSchema: 2 });
    expect(out.excluded).toBeNull();
    expect(out.samples).toHaveLength(multi.length);
    out.samples.forEach((s, j) => {
      const d = decisionSample(engine, states[multi[j]!.i]!, teacher);
      expect(s.context).toEqual(contextFeaturesV2(d.view, teacher, engine));
      expect(s.context).toHaveLength(CONTEXT_FEATURE_NAMES_V2.length);
      expect(s.candidates).toEqual(d.legal.map((a) => candidateFeaturesV2(d.view, a, teacher, engine)));
      for (const c of s.candidates) expect(c.numeric).toHaveLength(CANDIDATE_FEATURE_NAMES_V2.length);
    });
    expect(CONTEXT_FEATURE_NAMES_V2.length).toBeGreaterThan(CONTEXT_FEATURE_NAMES.length);
    expect(CANDIDATE_FEATURE_NAMES_V2.length).toBeGreaterThan(CANDIDATE_FEATURE_NAMES.length);
  });

  it('[IMF-003] the schema changes only the vectors: counts, chosen index, metadata, candidate count and type index are those of schema 1', () => {
    const one = extractDecisions(rec, { ...OPTS, featureSchema: 1 });
    const two = extractDecisions(rec, { ...OPTS, featureSchema: 2 });
    expect(two.counts).toEqual(one.counts);
    expect(two.excluded).toEqual(one.excluded);
    expect(two.teacherSeen).toEqual(one.teacherSeen);
    expect(two.samples.length).toBe(one.samples.length);
    two.samples.forEach((s, j) => {
      const r5 = one.samples[j]!;
      expect(s.chosen).toBe(r5.chosen);
      expect(s.meta).toEqual(r5.meta);
      expect(s.candidates.map((c) => c.typeIndex)).toEqual(r5.candidates.map((c) => c.typeIndex));
      // the schema 2 vectors extend the schema 1 ones: the first entries are the R5 values
      expect(s.context.slice(0, CONTEXT_FEATURE_NAMES.length)).toEqual(r5.context);
      s.candidates.forEach((c, k) => expect(c.numeric.slice(0, CANDIDATE_FEATURE_NAMES.length)).toEqual(r5.candidates[k]!.numeric));
    });
  });

  it('[IMF-003] extractAll passes the schema through, and the counts do not depend on it', () => {
    const other = recordOf('lma-10', 's15', { mirror: true }).rec;
    const one = extractAll([rec, other], { ...OPTS, featureSchema: 1 });
    const two = extractAll([rec, other], { ...OPTS, featureSchema: 2 });
    expect(two.total).toEqual(one.total);
    expect(two.perScenario).toEqual(one.perScenario);
    expect(two.samples[0]!.context).toHaveLength(CONTEXT_FEATURE_NAMES_V2.length);
    expect(one.samples[0]!.context).toHaveLength(CONTEXT_FEATURE_NAMES.length);
    expect(JSON.stringify(extractAll([rec, other], { ...OPTS, featureSchema: 2 }))).toBe(JSON.stringify(two));
  });

  it('[IMF-003] a schema that is not 1 or 2 is refused, naming it', () => {
    for (const bad of [0, 3, 1.5, '2', null]) expect(() => extractDecisions(rec, { ...OPTS, featureSchema: bad as never }), String(bad)).toThrow(/feature schema/);
  });
});
