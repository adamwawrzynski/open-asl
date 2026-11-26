/**
 * IMF-002: the model loader and the `imit` bot by feature schema.
 *
 * `fixtures/imitation-r5-student/`:
 *  - `model.json`: the schema 1 student of the R5 experiment (a copy of `experiments/r5-imitation/model.json` of the RL repo)
 *  - `actions.json`: 20 decisions of seeded Heuristic 2 games (this file's generator, `UPDATE_R5_STUDENT=1`) and the index of the legal list
 *    that the student chose, RECORDED WITH THE CODE BEFORE IMF-002 (the bot of fork commit 7849d91, run before the loader and the bot were
 *    changed). The test replays the decisions with the current code and expects the same indices.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scenarioById } from '@asl/content';
import type { Action } from '@asl/engine';
import { rngFor } from '../src';
import {
  ACTION_TYPES,
  CANDIDATE_FEATURE_NAMES,
  CANDIDATE_FEATURE_NAMES_V2,
  CONTEXT_FEATURE_NAMES,
  CONTEXT_FEATURE_NAMES_V2,
  candidateFeatures,
  candidateFeaturesV2,
  contextFeatures,
  contextFeaturesV2,
  loadImitationModel,
  makeImitationBot,
  scoreCandidates,
} from '../src/imitation';
import type { ImitationModel, ImitationRuntime } from '../src/imitation';
import { imitationModelJson } from './imitationModelFixture';
import { positions } from './imitationPositions';
import type { Position } from './imitationPositions';

const DIR = fileURLToPath(new URL('./fixtures/imitation-r5-student/', import.meta.url));
const readJson = (name: string): unknown => JSON.parse(readFileSync(DIR + name, 'utf8'));

interface RecordedDecision {
  scenario: string;
  /** Index in `positions(scenario, PER_SCENARIO, { seed: SEED })`. */
  position: number;
  side: string;
  legalCount: number;
  /** The index of the legal list the pre-change student chose (greedy). */
  chosen: number;
}
interface RecordedActions {
  schema: 1;
  seed: string;
  decisions: RecordedDecision[];
}

const SEED = 'imd';
const SCENARIOS = ['sk-s7', 'lma-6', 'sk-s31', 'demo-armor'];
const PER_SCENARIO = 5;

const ctrl = new AbortController();

/** The index the greedy `imit` bot with `model` chooses in the position (its seat, its view, its legal list). */
async function chosenIndex(model: ImitationModel, scenario: string, p: Position, runtime: ImitationRuntime = {}): Promise<number> {
  const bot = makeImitationBot({ model }, runtime);
  const session = await bot.start({ scenario: scenarioById(scenario)!, side: p.side, engine: p.engine, seed: 'imf-002' });
  const action = await session.choose({ view: p.view, legal: p.legal, rand: rngFor('imf-002', p.side, 'imit-test'), signal: ctrl.signal });
  return p.legal.indexOf(action as Action);
}

const loadStudent = (): ImitationModel => loadImitationModel(readJson('model.json'));

if (process.env['UPDATE_R5_STUDENT'] === '1') {
  describe('[IMF-002] records the actions of the R5 student (UPDATE_R5_STUDENT=1)', () => {
    it('writes actions.json', async () => {
      const student = loadStudent();
      const decisions: RecordedDecision[] = [];
      for (const scenario of SCENARIOS) {
        const ps = await positions(scenario, PER_SCENARIO, { seed: SEED });
        for (let i = 0; i < ps.length; i++) {
          const p = ps[i]!;
          decisions.push({ scenario, position: i, side: p.side, legalCount: p.legal.length, chosen: await chosenIndex(student, scenario, p) });
        }
      }
      const doc: RecordedActions = { schema: 1, seed: SEED, decisions };
      writeFileSync(DIR + 'actions.json', JSON.stringify(doc, null, 1) + '\n');
    }, 600_000);
  });
} else {
  describe('[IMF-002] the R5 student is unchanged', () => {
    it('[IMF-002] the schema 1 student of the R5 experiment plays 20 recorded decisions and chooses the same actions as before the change', async () => {
      const student = loadStudent();
      expect(student.featureSchema).toBe(1);
      const rec = readJson('actions.json') as RecordedActions;
      expect(rec.decisions.length).toBe(20);
      expect(rec.seed).toBe(SEED);
      const chosen: number[] = [];
      for (const scenario of SCENARIOS) {
        const ps = await positions(scenario, PER_SCENARIO, { seed: rec.seed });
        for (const d of rec.decisions.filter((x) => x.scenario === scenario)) {
          const p = ps[d.position]!;
          expect(p.side).toBe(d.side);
          expect(p.legal.length).toBe(d.legalCount);
          const index = await chosenIndex(student, scenario, p);
          expect(index, `${scenario} position ${d.position}`).toBe(d.chosen);
          chosen.push(index);
        }
      }
      // the recorded decisions are not all the first action: the test would pass for a student that ignores its input
      expect(new Set(chosen).size).toBeGreaterThan(1);
    }, 240_000);
  });
}

const m1 = (opts: Parameters<typeof imitationModelJson>[0] = {}, over: Record<string, unknown> = {}): Record<string, unknown> =>
  imitationModelJson({ ...opts, featureSchema: 1 }, over);
const m2 = (opts: Parameters<typeof imitationModelJson>[0] = {}, over: Record<string, unknown> = {}): Record<string, unknown> =>
  imitationModelJson({ ...opts, featureSchema: 2 }, over);

describe('[IMF-002] the loader accepts schemas 1 and 2 and refuses a mismatch', () => {
  it('[IMF-002] a schema 1 model and a schema 2 model load and carry the lists and input sizes of their own schema', () => {
    const a = loadImitationModel(m1());
    expect(a.featureSchema).toBe(1);
    expect(a.contextFeatureNames).toEqual([...CONTEXT_FEATURE_NAMES]);
    expect(a.candidateFeatureNames).toEqual([...CANDIDATE_FEATURE_NAMES]);
    expect(a.contextEncoder[0]!.in).toBe(CONTEXT_FEATURE_NAMES.length);
    const b = loadImitationModel(m2());
    expect(b.featureSchema).toBe(2);
    expect(b.actionTypes).toEqual([...ACTION_TYPES]);
    expect(b.contextFeatureNames).toEqual([...CONTEXT_FEATURE_NAMES_V2]);
    expect(b.candidateFeatureNames).toEqual([...CANDIDATE_FEATURE_NAMES_V2]);
    expect(b.contextEncoder[0]!.in).toBe(CONTEXT_FEATURE_NAMES_V2.length);
    expect(b.candidateEncoder[0]!.in).toBe(CANDIDATE_FEATURE_NAMES_V2.length);
    expect(CONTEXT_FEATURE_NAMES_V2.length).toBeGreaterThan(CONTEXT_FEATURE_NAMES.length);
    expect(b.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(b.hash).not.toBe(a.hash);
  });

  it('[IMF-002] the forward pass is unchanged: a schema 2 model of the right sizes scores schema 2 vectors, and the sizes come from the model', () => {
    const model = loadImitationModel(m2({ seed: 3 }));
    const ctx = Array.from({ length: CONTEXT_FEATURE_NAMES_V2.length }, (_, i) => (i % 5) / 4);
    const cands = [0, 1, 2].map((k) => ({
      typeIndex: k,
      numeric: Array.from({ length: CANDIDATE_FEATURE_NAMES_V2.length }, (_, i) => ((i + k) % 7) / 6),
    }));
    const logits = scoreCandidates(ctx, cands, model);
    expect(logits).toHaveLength(3);
    for (const l of logits) expect(Number.isFinite(l)).toBe(true);
    expect(new Set(logits).size).toBeGreaterThan(1);
    // schema 1 sized vectors do not fit a schema 2 model
    expect(() => scoreCandidates(ctx.slice(0, CONTEXT_FEATURE_NAMES.length), cands, model)).toThrow();
  });

  it('[IMF-002] a schema 2 model whose name lists have the schema 1 sizes is refused naming both schemas', () => {
    const j = m2({}, { contextFeatureNames: [...CONTEXT_FEATURE_NAMES], candidateFeatureNames: [...CANDIDATE_FEATURE_NAMES] });
    let message = '';
    try {
      loadImitationModel(j);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/contextFeatureNames/);
    expect(message).toMatch(/schema 1/);
    expect(message).toMatch(/schema 2/);
    // only the candidate list is of schema 1
    const k = m2({}, { candidateFeatureNames: [...CANDIDATE_FEATURE_NAMES] });
    expect(() => loadImitationModel(k)).toThrow(/candidateFeatureNames.*schema 1.*schema 2|candidateFeatureNames.*schema 2.*schema 1/);
  });

  it('[IMF-002] a schema 1 model with the schema 2 lists is refused naming both schemas', () => {
    const j = m1({}, { contextFeatureNames: [...CONTEXT_FEATURE_NAMES_V2], candidateFeatureNames: [...CANDIDATE_FEATURE_NAMES_V2] });
    let message = '';
    try {
      loadImitationModel(j);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/contextFeatureNames/);
    expect(message).toMatch(/schema 1/);
    expect(message).toMatch(/schema 2/);
  });

  it('[IMF-002] a schema 2 model keeps the first-difference message for a list that matches neither schema', () => {
    const c = m2();
    (c['contextFeatureNames'] as string[])[3] = 'bogusCtx';
    expect(() => loadImitationModel(c)).toThrow(/contextFeatureNames\[3\].*bogusCtx/);
    const d = m2();
    (d['candidateFeatureNames'] as string[])[CANDIDATE_FEATURE_NAMES_V2.length - 1] = 'bogusCand';
    expect(() => loadImitationModel(d)).toThrow(/candidateFeatureNames.*bogusCand/);
  });

  it('[IMF-002] a schema 2 model whose architecture has the schema 1 input sizes is refused', () => {
    const j = m2();
    (j['architecture'] as { contextEncoder: { in: number }[] }).contextEncoder[0]!.in = CONTEXT_FEATURE_NAMES.length;
    expect(() => loadImitationModel(j)).toThrow(/contextEncoder/);
    const k = m2();
    (k['normalization'] as { candidate: { mean: number[] } }).candidate.mean.length = CANDIDATE_FEATURE_NAMES.length;
    expect(() => loadImitationModel(k)).toThrow(/normalization\.candidate/);
  });

  it('[IMF-002] a featureSchema other than 1 or 2 is refused naming the value and the accepted ones, and nothing is returned', () => {
    for (const bad of [0, 3, -1, 1.5, '1', '2', null, undefined, NaN]) {
      let model: unknown;
      expect(() => {
        model = loadImitationModel({ ...m1(), featureSchema: bad });
      }, String(bad)).toThrow(/featureSchema.*1.*2/);
      expect(model).toBeUndefined();
    }
  });
});

describe('[IMF-002] the bot featurises with the schema of its model', () => {
  const models = (): { model1: ImitationModel; model2: ImitationModel } => ({
    model1: loadImitationModel(m1({ seed: 7 })),
    model2: loadImitationModel(m2({ seed: 7 })),
  });

  it('[IMF-002] describe() carries the feature schema of the model, and the parameter hash differs between a schema 1 and a schema 2 model', () => {
    const { model1, model2 } = models();
    const d1 = makeImitationBot({ model: model1 }).describe();
    const d2 = makeImitationBot({ model: model2 }).describe();
    expect((d1.params as { model: { featureSchema: number } }).model.featureSchema).toBe(1);
    expect((d2.params as { model: { featureSchema: number } }).model.featureSchema).toBe(2);
    expect(d1.paramsHash).not.toBe(d2.paramsHash);
    // the same weights shape (same hidden sizes and seed) in both schemas
    expect(model1.contextEncoder.slice(1).map((l) => l.out)).toEqual(model2.contextEncoder.slice(1).map((l) => l.out));
  });

  it('[IMF-002] a bot is not built from a model that claims another schema than 1 or 2', () => {
    const { model2 } = models();
    expect(() => makeImitationBot({ model: Object.freeze({ ...model2, featureSchema: 3 }) as unknown as ImitationModel })).toThrow(/loadImitationModel/);
  });

  it('[IMF-002] a schema 2 model makes the bot call contextFeaturesV2 / candidateFeaturesV2, a schema 1 model the schema 1 functions', async () => {
    const { model1, model2 } = models();
    const ps = await positions('sk-s7', 3, { seed: SEED });
    for (const p of ps) {
      for (const [model, ctxFn, candFn, ctxLen, candLen] of [
        [model1, contextFeatures, candidateFeatures, CONTEXT_FEATURE_NAMES.length, CANDIDATE_FEATURE_NAMES.length],
        [model2, contextFeaturesV2, candidateFeaturesV2, CONTEXT_FEATURE_NAMES_V2.length, CANDIDATE_FEATURE_NAMES_V2.length],
      ] as const) {
        const seen: { ctx: number[]; cands: { typeIndex: number; numeric: number[] }[] }[] = [];
        const score: ImitationRuntime['score'] = (ctx, cands, m) => {
          seen.push({ ctx: Array.from(ctx), cands: cands.map((c) => ({ typeIndex: c.typeIndex, numeric: Array.from(c.numeric) })) });
          return scoreCandidates(ctx, cands, m);
        };
        const index = await chosenIndex(model, 'sk-s7', p, { score });
        expect(index).toBeGreaterThanOrEqual(0);
        expect(seen).toHaveLength(1);
        expect(seen[0]!.ctx).toHaveLength(ctxLen);
        expect(seen[0]!.ctx).toEqual(ctxFn(p.view, p.side, p.engine));
        expect(seen[0]!.cands).toHaveLength(p.legal.length);
        p.legal.forEach((a, i) => {
          const f = candFn(p.view, a, p.side, p.engine);
          expect(seen[0]!.cands[i]!.numeric).toHaveLength(candLen);
          expect(seen[0]!.cands[i]!.typeIndex).toBe(f.typeIndex);
          expect(seen[0]!.cands[i]!.numeric).toEqual(f.numeric);
        });
      }
    }
  }, 120_000);

  it('[IMF-002] a schema 2 bot answers with an element of the legal list and counts no swallowed error', async () => {
    const { model2 } = models();
    const p = (await positions('sk-s7', 1, { seed: SEED }))[0]!;
    const bot = makeImitationBot({ model: model2 });
    const session = (await bot.start({ scenario: scenarioById('sk-s7')!, side: p.side, engine: p.engine, seed: 'imf-002' })) as {
      choose: (r: unknown) => Promise<Action>;
      stats: () => { swallowedErrors: number; lastError: string | null; fallbacks: number };
    };
    const action = await session.choose({ view: p.view, legal: p.legal, rand: rngFor('imf-002', p.side, 'imit-test'), signal: ctrl.signal });
    expect(p.legal.includes(action)).toBe(true);
    expect(session.stats().swallowedErrors).toBe(0);
    expect(session.stats().lastError).toBeNull();
    expect(session.stats().fallbacks).toBe(0);
  }, 60_000);
});
