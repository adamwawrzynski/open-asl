/**
 * IMP-003, the parity fixture (task 4.5): the TypeScript forward pass against the PYTHON logits of a model trained by the real trainer.
 *
 * `fixtures/imitation-parity/`:
 *  - `model.json`: exported by `asl_rl.train_bc` after a short real run (`config.json`) on the RL fixture dataset (60 samples)
 *  - `decisions.json`: featurised decisions of REAL positions of seeded games (this file's generator, `UPDATE_PARITY=1`), float32-exact
 *  - `logits.json`: the logits of those decisions from `python -m asl_rl.parity` (the network rebuilt from `model.json` only; the RL repo's
 *    tests check them against the torch forward of the trained model), float32-exact
 * Regeneration: see `python/README.md` of the RL repo, "Parity fixture".
 *
 * `fixtures/imitation-parity-v2/` (R5b, IMF-002): the same for a schema 2 model, with a handful of decisions featurised by `contextFeaturesV2` /
 * `candidateFeaturesV2` on real positions (`UPDATE_PARITY_V2=1`); the model is a small one trained by the real trainer on a dataset built from those
 * decisions (the RL repo, `python/README.md`), and the logits are the Python logits of the exported JSON. The tests titled `IMF-002` score it.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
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
  scoreCandidates,
} from '../src/imitation';
import { SEARCH_SCENARIOS } from '../src/search/scenarios';
import { attackerOf } from './harness';
import { allPositions, pickEvenly, type Position } from './imitationPositions';
import { scenarioById } from '@asl/content';

const DIR = fileURLToPath(new URL('./fixtures/imitation-parity/', import.meta.url));
const read = (name: string): Buffer => readFileSync(DIR + name);
const DIR_V2 = fileURLToPath(new URL('./fixtures/imitation-parity-v2/', import.meta.url));
const readV2 = (name: string): Buffer => readFileSync(DIR_V2 + name);

interface FixtureDecision {
  scenario: string;
  side: string;
  attacker: boolean;
  turn: number;
  context: number[];
  candidates: { type: number; numeric: number[] }[];
}
interface Decisions {
  schema: 1;
  decisions: FixtureDecision[];
}
interface Logits {
  schema: 1;
  count: number;
  modelSha256: string;
  decisionsSha256: string;
  logits: number[][];
}

interface DecisionsV2 {
  schema: 1;
  featureSchema: 2;
  contextFeatureNames: string[];
  candidateFeatureNames: string[];
  actionTypes: string[];
  decisions: FixtureDecision[];
}

// ---------------------------------------------------------------------------------------------------- the generator (UPDATE_PARITY=1)

const PER_SCENARIO = 16;
const SEED = 'imd';
const f32 = (x: number): number => Math.fround(x);

function featurised(sc: string, p: Position, step: number): FixtureDecision & { step: number } {
  const attacker = attackerOf(scenarioById(sc)!);
  return {
    scenario: sc,
    side: p.side,
    attacker: p.side === attacker,
    turn: p.view.turn,
    step,
    context: contextFeatures(p.view, p.side, p.engine).map(f32),
    candidates: p.legal.map((a) => {
      const f = candidateFeatures(p.view, a, p.side, p.engine);
      return { type: f.typeIndex, numeric: f.numeric.map(f32) };
    }),
  };
}

/**
 * PER_SCENARIO evenly spread decisions of a seeded Heuristic 2 game of every SEARCH_SCENARIO (both seats, early and late turns), plus the decision with the
 * most candidates of each game, plus, for every action type that occurs in those games but not yet in the selection, the smallest decision that has it.
 */
async function buildDecisions(): Promise<Decisions> {
  const pools: { sc: string; items: (FixtureDecision & { step: number })[] }[] = [];
  for (const sc of SEARCH_SCENARIOS) {
    const all = await allPositions(sc, { seed: SEED });
    pools.push({ sc, items: all.map((p, i) => featurised(sc, p, i)) });
  }
  const chosen = new Set<FixtureDecision>();
  for (const { items } of pools) {
    for (const d of pickEvenly(items, PER_SCENARIO)) chosen.add(d);
    chosen.add(items.reduce((best, d) => (d.candidates.length > best.candidates.length ? d : best), items[0]!));
  }
  const seen = new Set<number>();
  for (const d of chosen) for (const c of d.candidates) seen.add(c.type);
  const flat = pools.flatMap((p) => p.items);
  for (let t = 0; t < ACTION_TYPES.length; t++) {
    if (seen.has(t)) continue;
    const have = flat.filter((d) => d.candidates.some((c) => c.type === t));
    if (have.length === 0) continue;
    const pick = have.reduce((best, d) => (d.candidates.length < best.candidates.length ? d : best));
    chosen.add(pick);
    for (const c of pick.candidates) seen.add(c.type);
  }
  const decisions = pools.flatMap((p) => p.items.filter((d) => chosen.has(d))).map(({ step: _step, ...d }) => d);
  return { schema: 1, decisions };
}

const SCENARIOS_V2 = ['sk-s7', 'lma-6', 'sk-s31', 'demo-armor'];
const PER_SCENARIO_V2 = 6;
const MAX_CANDIDATES_V2 = 40;

/** A handful of schema 2 decisions: PER_SCENARIO_V2 evenly spread decisions (at most MAX_CANDIDATES_V2 legal actions) of a seeded Heuristic 2 game of each of SCENARIOS_V2. */
async function buildDecisionsV2(): Promise<DecisionsV2> {
  const decisions: FixtureDecision[] = [];
  for (const sc of SCENARIOS_V2) {
    const attacker = attackerOf(scenarioById(sc)!);
    const small = (await allPositions(sc, { seed: SEED })).filter((p) => p.legal.length <= MAX_CANDIDATES_V2);
    for (const p of pickEvenly(small, PER_SCENARIO_V2)) {
      decisions.push({
        scenario: sc,
        side: p.side,
        attacker: p.side === attacker,
        turn: p.view.turn,
        context: contextFeaturesV2(p.view, p.side, p.engine).map(f32),
        candidates: p.legal.map((a) => {
          const f = candidateFeaturesV2(p.view, a, p.side, p.engine);
          return { type: f.typeIndex, numeric: f.numeric.map(f32) };
        }),
      });
    }
  }
  return { schema: 1, featureSchema: 2, contextFeatureNames: [...CONTEXT_FEATURE_NAMES_V2], candidateFeatureNames: [...CANDIDATE_FEATURE_NAMES_V2], actionTypes: [...ACTION_TYPES], decisions };
}

if (process.env['UPDATE_PARITY_V2'] === '1') {
  describe('[IMF-002] records the decisions of the schema 2 parity fixture (UPDATE_PARITY_V2=1)', () => {
    it('writes imitation-parity-v2/decisions.json', async () => {
      writeFileSync(DIR_V2 + 'decisions.json', JSON.stringify(await buildDecisionsV2()) + '\n');
    }, 600_000);
  });
} else if (process.env['UPDATE_PARITY'] === '1') {
  describe('[IMP-003] records the decisions of the parity fixture (UPDATE_PARITY=1)', () => {
    it('writes decisions.json', async () => {
      const doc = await buildDecisions();
      writeFileSync(DIR + 'decisions.json', JSON.stringify(doc) + '\n');
    }, 600_000);
  });
} else {
  // ------------------------------------------------------------------------------------------------------------ the parity tests
  const model = loadImitationModel(JSON.parse(read('model.json').toString('utf8')));
  const decisionsDoc = JSON.parse(read('decisions.json').toString('utf8')) as Decisions;
  const logitsDoc = JSON.parse(read('logits.json').toString('utf8')) as Logits;
  const decisions = decisionsDoc.decisions;
  const py = logitsDoc.logits;
  const score = (d: FixtureDecision, m = model): number[] =>
    scoreCandidates(d.context, d.candidates.map((c) => ({ typeIndex: c.type, numeric: c.numeric })), m);

  describe('[IMP-003] the parity fixture', () => {
    it('[IMP-003] has at least 200 real decisions that cover scenarios, seats, turns, candidate counts and action types', () => {
      expect(decisions.length).toBeGreaterThanOrEqual(200);
      const sizes = new Set(decisions.map((d) => d.candidates.length));
      expect(Math.min(...sizes)).toBe(2);
      expect(sizes.size).toBeGreaterThanOrEqual(8);
      expect(Math.max(...sizes)).toBeGreaterThanOrEqual(10);
      const scenarios = new Set(decisions.map((d) => d.scenario));
      expect(scenarios.size).toBeGreaterThanOrEqual(5);
      expect([...scenarios].every((s) => SEARCH_SCENARIOS.includes(s))).toBe(true);
      expect(new Set(decisions.map((d) => d.attacker))).toEqual(new Set([true, false]));
      const turns = decisions.map((d) => d.turn);
      expect(Math.min(...turns)).toBeLessThanOrEqual(1);
      expect(Math.max(...turns)).toBeGreaterThanOrEqual(4);
      const types = new Set(decisions.flatMap((d) => d.candidates.map((c) => c.type)));
      expect(types.size).toBeGreaterThanOrEqual(15);
      // every action type that occurs in the 14 games is in the fixture (the generator adds the missing ones): the exact set, as indices into ACTION_TYPES
      expect([...types].sort((x, y) => x - y)).toEqual([
        2, 4, 5, 7, 8, 9, 10, 14, 15, 16, 17, 18, 19, 20, 21, 24, 25, 30, 31, 32, 34, 35, 36, 39, 41, 44, 45, 46, 48, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63,
      ]);
      for (const t of types) expect(Number.isInteger(t) && t >= 0 && t < ACTION_TYPES.length).toBe(true);
    });

    it('[IMP-003] every number is float32-exact and every vector has the width of the model', () => {
      for (const d of decisions) {
        expect(d.context).toHaveLength(CONTEXT_FEATURE_NAMES.length);
        for (const x of d.context) expect(Math.fround(x)).toBe(x);
        for (const c of d.candidates) {
          expect(c.numeric).toHaveLength(CANDIDATE_FEATURE_NAMES.length);
          for (const x of c.numeric) expect(Math.fround(x)).toBe(x);
        }
      }
      for (const row of py) for (const x of row) expect(Math.fround(x)).toBe(x);
    });

    it('[IMP-003] the logits file belongs to this model and these decisions (their sha256) and has one logit per candidate', () => {
      expect(logitsDoc.modelSha256).toBe(createHash('sha256').update(read('model.json')).digest('hex'));
      expect(logitsDoc.decisionsSha256).toBe(createHash('sha256').update(read('decisions.json')).digest('hex'));
      expect(logitsDoc.count).toBe(decisions.length);
      expect(py.map((r) => r.length)).toEqual(decisions.map((d) => d.candidates.length));
    });

    it('[IMP-003] config.json is the configuration the model was trained with (its provenance.config)', () => {
      const raw = JSON.parse(read('model.json').toString('utf8')) as { provenance: { config: unknown } };
      expect(JSON.parse(read('config.json').toString('utf8'))).toEqual(raw.provenance.config);
    });

    it('[IMP-003] the fixture is not degenerate: every normalised input and every logit is below 1e3 in magnitude', () => {
      const z = (x: number, mean: number, std: number): number => Math.abs((x - mean) / Math.max(std, 1e-6));
      const nc = model.normalization.context;
      const nk = model.normalization.candidate;
      let maxZ = 0;
      for (const d of decisions) {
        d.context.forEach((x, i) => (maxZ = Math.max(maxZ, z(x, nc.mean[i]!, nc.std[i]!))));
        for (const c of d.candidates) c.numeric.forEach((x, i) => (maxZ = Math.max(maxZ, z(x, nk.mean[i]!, nk.std[i]!))));
      }
      const maxLogit = Math.max(...py.flat().map(Math.abs));
      console.log(`[IMP-003] fixture scale: max |normalised input| = ${maxZ.toFixed(2)}, max |logit| = ${maxLogit.toFixed(3)}`);
      expect(maxZ).toBeLessThan(1e3);
      expect(maxLogit).toBeLessThan(1e3);
      // the trainer's stdFloor (0.01), not the format floor of 1e-6, is what the model stores
      expect(Math.min(...nc.std, ...nk.std)).toBeGreaterThanOrEqual(0.01);
    });

    it('[IMP-003] the model is a trained one: non-trivial weights, the dimensions of the config', () => {
      expect(model.provenance.trainerCommit).toMatch(/^[0-9a-f]{40}/);
      expect(model.contextEncoder.map((l) => l.out)).toEqual([32, 16]);
      expect(model.candidateEncoder.map((l) => l.out)).toEqual([32, 16]);
      expect(model.head.map((l) => l.out)).toEqual([32, 1]);
      expect(model.typeEmbedding.dim).toBe(8);
      let sq = 0;
      for (const l of [...model.contextEncoder, ...model.candidateEncoder, ...model.head]) for (const w of [...l.weight, ...l.bias]) sq += w * w;
      for (const w of model.typeEmbedding.weight) sq += w * w;
      expect(Math.sqrt(sq)).toBeGreaterThan(10);
      // the python logits of the fixture are not degenerate
      expect(new Set(py.flat().map((x) => x.toFixed(6))).size).toBeGreaterThan(500);
    });
  });

  describe('[IMP-003] TypeScript logits against the Python logits', () => {
    it('[IMP-003] every logit of every decision is within 1e-4 of the Python logit (the maximum is reported)', () => {
      let worst = 0;
      decisions.forEach((d, i) => {
        const ts = score(d);
        expect(ts).toHaveLength(py[i]!.length);
        ts.forEach((x, j) => {
          const diff = Math.abs(x - py[i]![j]!);
          if (diff > worst) worst = diff;
          expect(diff, `decision ${i} (${d.scenario}) candidate ${j}: ts ${x} py ${py[i]![j]}`).toBeLessThan(1e-4);
        });
      });
      console.log(`[IMP-003] parity: max |ts - py| over ${decisions.length} decisions, ${py.flat().length} logits = ${worst.toExponential(3)}`);
    });

    it('[IMP-003] the argmax is identical wherever the two best Python logits differ by more than 1e-3', () => {
      let checked = 0;
      decisions.forEach((d, i) => {
        const p = py[i]!;
        const sorted = [...p].sort((a, b) => b - a);
        if (!(sorted[0]! - sorted[1]! > 1e-3)) return;
        checked++;
        const ts = score(d);
        expect(ts.indexOf(Math.max(...ts)), `decision ${i} (${d.scenario})`).toBe(p.indexOf(sorted[0]!));
      });
      expect(checked, 'the check must not be vacuous').toBeGreaterThanOrEqual(150);
    });

    it('[IMP-003] the same decision in a seeded random order gives the same logits, reordered, within 1e-6', () => {
      let a = 12345;
      const rnd = (): number => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      let moved = 0;
      decisions.forEach((d, i) => {
        const n = d.candidates.length;
        const perm = Array.from({ length: n }, (_, k) => k);
        for (let k = n - 1; k > 0; k--) {
          const j = Math.floor(rnd() * (k + 1));
          [perm[k], perm[j]] = [perm[j]!, perm[k]!];
        }
        if (perm.some((p, k) => p !== k)) moved++;
        const shuffled = score({ ...d, candidates: perm.map((k) => d.candidates[k]!) });
        const base = score(d);
        perm.forEach((orig, k) => {
          expect(Math.abs(shuffled[k]! - base[orig]!), `decision ${i} candidate ${orig}`).toBeLessThan(1e-6);
          expect(Math.abs(shuffled[k]! - py[i]![orig]!)).toBeLessThan(1e-4);
        });
      });
      expect(moved).toBeGreaterThan(decisions.length * 0.9);
    });

    it('[IMP-003] scoring is pure: twice gives bit-identical logits, and neither the inputs nor the model are mutated', () => {
      const deepFreeze = <T>(v: T): T => {
        if (v && typeof v === 'object' && !Object.isFrozen(v)) {
          Object.values(v).forEach(deepFreeze);
          Object.freeze(v);
        }
        return v;
      };
      const tensors = (): Float32Array[] => [
        model.typeEmbedding.weight,
        ...[...model.contextEncoder, ...model.candidateEncoder, ...model.head].flatMap((l) => [l.weight, l.bias]),
      ];
      const before = tensors().map((t) => t.slice());
      const norm = JSON.stringify(model.normalization);
      for (const d of decisions) {
        // the context, the candidates array and every {typeIndex, numeric} wrapper handed to scoreCandidates are frozen too
        const frozen = deepFreeze(structuredClone(d)); // writing to a frozen input throws in strict mode (modules are strict)
        const ctx = frozen.context;
        const cands = deepFreeze(frozen.candidates.map((c) => ({ typeIndex: c.type, numeric: c.numeric })));
        const one = scoreCandidates(ctx, cands, model);
        const two = scoreCandidates(ctx, cands, model);
        // bit patterns (not `toEqual` on ArrayBuffers, which does not compare bytes): -0 / 0 and every NaN payload are told apart
        expect(Buffer.compare(Buffer.from(new Float64Array(two).buffer), Buffer.from(new Float64Array(one).buffer))).toBe(0);
        expect(two.every((x, i) => Object.is(x, one[i]))).toBe(true);
        expect(JSON.stringify(frozen)).toBe(JSON.stringify(d));
      }
      tensors().forEach((t, i) => expect(t).toEqual(before[i]));
      expect(JSON.stringify(model.normalization)).toBe(norm);
      expect(loadImitationModel(JSON.parse(read('model.json').toString('utf8'))).hash).toBe(model.hash);
    });
  });

  // ------------------------------------------------------------------------------------------------------------ schema 2 (IMF-002)
  describe('[IMF-002] the schema 2 parity fixture', () => {
    const model2 = loadImitationModel(JSON.parse(readV2('model.json').toString('utf8')));
    const doc2 = JSON.parse(readV2('decisions.json').toString('utf8')) as DecisionsV2;
    const logits2 = JSON.parse(readV2('logits.json').toString('utf8')) as Logits;
    const dec2 = doc2.decisions;
    const py2 = logits2.logits;
    const score2 = (d: FixtureDecision): number[] => scoreCandidates(d.context, d.candidates.map((c) => ({ typeIndex: c.type, numeric: c.numeric })), model2);

    it('[IMF-002] is a schema 2 model of the schema 2 lists and sizes, scored on schema 2 sized decisions from real positions', () => {
      expect(model2.featureSchema).toBe(2);
      expect(model2.contextFeatureNames).toEqual([...CONTEXT_FEATURE_NAMES_V2]);
      expect(model2.candidateFeatureNames).toEqual([...CANDIDATE_FEATURE_NAMES_V2]);
      expect(model2.contextEncoder[0]!.in).toBe(CONTEXT_FEATURE_NAMES_V2.length);
      expect(model2.candidateEncoder[0]!.in).toBe(CANDIDATE_FEATURE_NAMES_V2.length);
      expect(doc2.featureSchema).toBe(2);
      expect(doc2.contextFeatureNames).toEqual([...CONTEXT_FEATURE_NAMES_V2]);
      expect(doc2.candidateFeatureNames).toEqual([...CANDIDATE_FEATURE_NAMES_V2]);
      expect(doc2.actionTypes).toEqual([...ACTION_TYPES]);
      expect(dec2.length).toBeGreaterThanOrEqual(12);
      expect(dec2.length).toBeLessThanOrEqual(40);
      expect(new Set(dec2.map((d) => d.scenario)).size).toBeGreaterThanOrEqual(3);
      expect(new Set(dec2.map((d) => d.attacker))).toEqual(new Set([true, false]));
      expect(new Set(dec2.map((d) => d.candidates.length)).size).toBeGreaterThanOrEqual(5);
      for (const d of dec2) {
        expect(d.context).toHaveLength(CONTEXT_FEATURE_NAMES_V2.length);
        for (const x of d.context) expect(Math.fround(x)).toBe(x);
        for (const c of d.candidates) {
          expect(c.numeric).toHaveLength(CANDIDATE_FEATURE_NAMES_V2.length);
          for (const x of c.numeric) expect(Math.fround(x)).toBe(x);
        }
      }
      for (const row of py2) for (const x of row) expect(Math.fround(x)).toBe(x);
      // the schema 2 additions are exercised: at least one nonzero value in each additional context and candidate column over the fixture
      const ctxExtra = CONTEXT_FEATURE_NAMES_V2.slice(CONTEXT_FEATURE_NAMES.length).map((_, i) => dec2.some((d) => d.context[CONTEXT_FEATURE_NAMES.length + i] !== 0));
      const candExtra = CANDIDATE_FEATURE_NAMES_V2.slice(CANDIDATE_FEATURE_NAMES.length).map((_, i) => dec2.some((d) => d.candidates.some((c) => c.numeric[CANDIDATE_FEATURE_NAMES.length + i] !== 0)));
      expect(ctxExtra.filter(Boolean).length).toBeGreaterThanOrEqual(4);
      expect(candExtra.filter(Boolean).length).toBeGreaterThanOrEqual(15);
    });

    it('[IMF-002] the logits file belongs to this model and these decisions (their sha256) and has one logit per candidate; config.json is the training configuration', () => {
      expect(logits2.modelSha256).toBe(createHash('sha256').update(readV2('model.json')).digest('hex'));
      expect(logits2.decisionsSha256).toBe(createHash('sha256').update(readV2('decisions.json')).digest('hex'));
      expect(logits2.count).toBe(dec2.length);
      expect(py2.map((r) => r.length)).toEqual(dec2.map((d) => d.candidates.length));
      const raw = JSON.parse(readV2('model.json').toString('utf8')) as { provenance: { config: unknown } };
      expect(JSON.parse(readV2('config.json').toString('utf8'))).toEqual(raw.provenance.config);
    });

    it('[IMF-002] the fixture is not degenerate: every normalised input and every logit is below 1e3, the stored stds are at least 0.01, the logits differ', () => {
      const z = (x: number, mean: number, std: number): number => Math.abs((x - mean) / Math.max(std, 1e-6));
      const nc = model2.normalization.context;
      const nk = model2.normalization.candidate;
      let maxZ = 0;
      for (const d of dec2) {
        d.context.forEach((x, i) => (maxZ = Math.max(maxZ, z(x, nc.mean[i]!, nc.std[i]!))));
        for (const c of d.candidates) c.numeric.forEach((x, i) => (maxZ = Math.max(maxZ, z(x, nk.mean[i]!, nk.std[i]!))));
      }
      const maxLogit = Math.max(...py2.flat().map(Math.abs));
      console.log(`[IMF-002] schema 2 fixture scale: max |normalised input| = ${maxZ.toFixed(2)}, max |logit| = ${maxLogit.toFixed(3)}`);
      expect(maxZ).toBeLessThan(1e3);
      expect(maxLogit).toBeLessThan(1e3);
      expect(Math.min(...nc.std, ...nk.std)).toBeGreaterThanOrEqual(0.01);
      expect(new Set(py2.flat().map((x) => x.toFixed(6))).size).toBeGreaterThan(py2.flat().length / 2);
    });

    it('[IMF-002] every logit of every schema 2 decision is within 1e-4 of the Python logit (the maximum is reported)', () => {
      let worst = 0;
      dec2.forEach((d, i) => {
        const ts = score2(d);
        expect(ts).toHaveLength(py2[i]!.length);
        ts.forEach((x, j) => {
          const diff = Math.abs(x - py2[i]![j]!);
          if (diff > worst) worst = diff;
          expect(diff, `decision ${i} (${d.scenario}) candidate ${j}: ts ${x} py ${py2[i]![j]}`).toBeLessThan(1e-4);
        });
      });
      console.log(`[IMF-002] schema 2 parity: max |ts - py| over ${dec2.length} decisions, ${py2.flat().length} logits = ${worst.toExponential(3)}`);
    });

    it('[IMF-002] the argmax is identical wherever the two best Python logits differ by more than 1e-3, and the logits do not depend on the candidate order', () => {
      let checked = 0;
      dec2.forEach((d, i) => {
        const p = py2[i]!;
        const sorted = [...p].sort((a, b) => b - a);
        const ts = score2(d);
        if (sorted[0]! - sorted[1]! > 1e-3) {
          checked++;
          expect(ts.indexOf(Math.max(...ts)), `decision ${i} (${d.scenario})`).toBe(p.indexOf(sorted[0]!));
        }
        const reversed = score2({ ...d, candidates: [...d.candidates].reverse() });
        ts.forEach((x, j) => expect(Math.abs(reversed[d.candidates.length - 1 - j]! - x), `decision ${i} candidate ${j}`).toBeLessThan(1e-6));
      });
      expect(checked, 'the check must not be vacuous').toBeGreaterThanOrEqual(Math.floor(dec2.length / 2));
    });

    it('[IMF-002] the schema 2 model refuses the schema 1 sized vectors of the same decisions (nothing is scored)', () => {
      const d = dec2[0]!;
      expect(() => scoreCandidates(d.context.slice(0, CONTEXT_FEATURE_NAMES.length), d.candidates.map((c) => ({ typeIndex: c.type, numeric: c.numeric })), model2)).toThrow(/context vector has length 47, expected 52/);
      expect(() => scoreCandidates(d.context, d.candidates.map((c) => ({ typeIndex: c.type, numeric: c.numeric.slice(0, CANDIDATE_FEATURE_NAMES.length) })), model2)).toThrow(/length 11/);
    });
  });
}
