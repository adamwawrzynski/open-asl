/**
 * The policy-value parity fixture (R6, PPO-001): the TypeScript combined forward (`forwardPolicyValue`) against the Python logits AND values of a schema 2 model with a
 * value head, trained a few steps by the RL repo (`python/tests/parity_value_fixture.py`), whose numbers are computed from the exported JSON only (`python -m asl_rl.parity`).
 * Fixture: `fixtures/imitation-parity-value/` (its README says how it was generated). The decisions are those of `fixtures/imitation-parity-v2/`.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ACTION_TYPES, CANDIDATE_FEATURE_NAMES_V2, CONTEXT_FEATURE_NAMES_V2, forwardPolicyValue, loadImitationModel, scoreCandidates } from '../src/imitation';

const DIR = fileURLToPath(new URL('./fixtures/imitation-parity-value/', import.meta.url));
const DIR_V2 = fileURLToPath(new URL('./fixtures/imitation-parity-v2/', import.meta.url));
const read = (name: string, dir = DIR): Buffer => readFileSync(dir + name);

interface Decision {
  context: number[];
  candidates: { type: number; numeric: number[] }[];
  scenario: string;
}
interface Decisions {
  featureSchema: 2;
  actionTypes: string[];
  decisions: Decision[];
}
interface Output {
  schema: 1;
  count: number;
  modelSha256: string;
  decisionsSha256: string;
  logits: number[][];
  values: number[];
}

const rawModel = JSON.parse(read('model.json').toString('utf8')) as { value: { hidden: number[]; layers: unknown[] }; provenance: { config: unknown } };
const model = loadImitationModel(JSON.parse(read('model.json').toString('utf8')));
const doc = JSON.parse(read('decisions.json').toString('utf8')) as Decisions;
const out = JSON.parse(read('logits.json').toString('utf8')) as Output;
const decisions = doc.decisions;
const cands = (d: Decision): { typeIndex: number; numeric: number[] }[] => d.candidates.map((c) => ({ typeIndex: c.type, numeric: c.numeric }));

describe('[PPO-001] the policy-value parity fixture', () => {
  it('[PPO-001] is a schema 2 model with a value head, scored on the decisions of the schema 2 fixture; the output belongs to this model and these decisions', () => {
    expect(model.featureSchema).toBe(2);
    expect(model.contextFeatureNames).toEqual([...CONTEXT_FEATURE_NAMES_V2]);
    expect(model.candidateFeatureNames).toEqual([...CANDIDATE_FEATURE_NAMES_V2]);
    expect(doc.actionTypes).toEqual([...ACTION_TYPES]);
    expect(model.value).toBeDefined();
    expect(model.value!.hidden).toEqual(rawModel.value.hidden);
    expect(model.value!.layers).toHaveLength(rawModel.value.hidden.length + 1);
    expect(decisions.length).toBeGreaterThanOrEqual(12);
    expect(read('decisions.json').equals(read('decisions.json', DIR_V2))).toBe(true); // the very same decisions as the schema 2 fixture
    expect(out.modelSha256).toBe(createHash('sha256').update(read('model.json')).digest('hex'));
    expect(out.decisionsSha256).toBe(createHash('sha256').update(read('decisions.json')).digest('hex'));
    expect(out.count).toBe(decisions.length);
    expect(out.logits.map((r) => r.length)).toEqual(decisions.map((d) => d.candidates.length));
    expect(out.values).toHaveLength(decisions.length);
    for (const x of [...out.logits.flat(), ...out.values]) expect(Math.fround(x)).toBe(x);
    expect(new Set(out.values.map((v) => v.toFixed(6))).size).toBeGreaterThan(decisions.length / 2); // the values differ: not a constant head
    expect(new Set(out.logits.flat().map((x) => x.toFixed(6))).size).toBeGreaterThan(out.logits.flat().length / 2);
  });

  it('[PPO-001] every logit and every value of every decision is within 1e-4 of the Python number (the maximum is reported)', () => {
    let worstLogit = 0;
    let worstValue = 0;
    decisions.forEach((d, i) => {
      const r = forwardPolicyValue(d.context, cands(d), model);
      expect(r.logits).toHaveLength(out.logits[i]!.length);
      expect(r.value).not.toBeNull();
      r.logits.forEach((x, j) => {
        const diff = Math.abs(x - out.logits[i]![j]!);
        worstLogit = Math.max(worstLogit, diff);
        expect(diff, `decision ${i} (${d.scenario}) candidate ${j}: ts ${x} py ${out.logits[i]![j]}`).toBeLessThan(1e-4);
      });
      const dv = Math.abs(r.value! - out.values[i]!);
      worstValue = Math.max(worstValue, dv);
      expect(dv, `decision ${i} (${d.scenario}) value: ts ${r.value} py ${out.values[i]}`).toBeLessThan(1e-4);
    });
    console.log(
      `[PPO-001] policy-value parity: max |ts - py| over ${decisions.length} decisions: logits ${worstLogit.toExponential(3)} (${out.logits.flat().length}), values ${worstValue.toExponential(3)}`,
    );
  });

  it('[PPO-001] the logits of the combined forward are those of scoreCandidates, and the value does not depend on the candidates of the decision', () => {
    for (const d of decisions) {
      const c = cands(d);
      const both = forwardPolicyValue(d.context, c, model);
      expect(both.logits).toEqual(scoreCandidates(d.context, c, model));
      const reversed = forwardPolicyValue(d.context, [...c].reverse(), model);
      expect(reversed.value).toBe(both.value);
      expect(forwardPolicyValue(d.context, c.slice(0, 1), model).value).toBe(both.value);
    }
  });
});
