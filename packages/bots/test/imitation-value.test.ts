/**
 * PPO-001 (R6, fork part): the optional value head of the model format, its loader and the combined forward `{ logits, value }`.
 *
 * The expected numbers of "unchanged" are LITERALS recorded with the code of bb0859a (before this change): the model hash and the `imit` bot's
 * `describe()` parameter hash of the schema 2 R5b parity fixture model and of the schema 1 R5 student, and the indices of the legal list that the
 * greedy bot chose on 20 recorded positions (`SCENARIOS` x `PER_SCENARIO`, seed `imd`, as in `imitation-schema.test.ts`).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scenarioById } from '@asl/content';
import type { Action } from '@asl/engine';
import { rngFor } from '../src';
import { CANDIDATE_FEATURE_NAMES_V2, CONTEXT_FEATURE_NAMES_V2, forwardPolicyValue, loadImitationModel, makeImitationBot, scoreCandidates } from '../src/imitation';
import type { ImitationModel } from '../src/imitation';
import { imitationModelJson, valueSectionJson, type FixtureTensor } from './imitationModelFixture';
import { positions } from './imitationPositions';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const fixtureJson = (dir: string, name: string): unknown => JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${dir}/${name}`, import.meta.url)), 'utf8'));
const CTX = CONTEXT_FEATURE_NAMES_V2.length;
const CAND = CANDIDATE_FEATURE_NAMES_V2.length;

const SCENARIOS = ['sk-s7', 'lma-6', 'sk-s31', 'demo-armor'];
const PER_SCENARIO = 5;
const ctrl = new AbortController();

async function chosenIndices(model: ImitationModel, temperature = 0): Promise<number[]> {
  const bot = makeImitationBot({ model, temperature });
  const out: number[] = [];
  for (const scenario of SCENARIOS) {
    for (const p of await positions(scenario, PER_SCENARIO, { seed: 'imd' })) {
      const session = await bot.start({ scenario: scenarioById(scenario)!, side: p.side, engine: p.engine, seed: 'imf-002' });
      const action = await session.choose({ view: p.view, legal: p.legal, rand: rngFor('imf-002', p.side, 'imit-test'), signal: ctrl.signal });
      out.push(p.legal.indexOf(action as Action));
    }
  }
  return out;
}

const refusal = (j: unknown): string => {
  try {
    loadImitationModel(j);
  } catch (e) {
    return (e as Error).message;
  }
  return '';
};

/** A schema 2 model with a context encoder of width 3 whose output on the context `ctx` below is [2.5, 0, 2], whatever the weights of the rest (all zero). */
function handModel(value: unknown): Json {
  const j = imitationModelJson({ featureSchema: 2, zero: true, contextHidden: [3] }, { value }) as Json;
  const t = (name: string): FixtureTensor => j['weights'][name] as FixtureTensor;
  t('contextEncoder.0.bias').data = [0.5, -1, 2]; // out = relu(W x + b); W is 0 except W[0][0] = 1
  t('contextEncoder.0.weight').data[0] = 1; // row 0, column 0
  return j;
}
const handContext = (): number[] => Array.from({ length: CTX }, (_, i) => (i === 0 ? 2 : 0)); // x0 = 2: ctx = [0.5 + 2, relu(-1), 2]
const someCandidates = (): { typeIndex: number; numeric: number[] }[] =>
  [0, 1, 2].map((k) => ({ typeIndex: k, numeric: Array.from({ length: CAND }, (_, i) => ((i + k) % 7) / 6) }));

describe('[PPO-001] policy-value model format', () => {
  describe('[PPO-001] a model without a value head is unchanged', () => {
    const cases: { dir: string; featureSchema: 1 | 2; modelHash: string; botHash: string; chosen: number[] }[] = [
      {
        dir: 'imitation-parity-v2',
        featureSchema: 2,
        modelHash: '87d884423c922091e92e96da34c45ab5af2f463377d639912eb7066cdc5ccdf7',
        botHash: '32fbe39095539f8cdca1d449be31ce68c5c9ffc1753a0955cf459b8a3bce85d3',
        chosen: [28, 4, 7, 5, 1, 8, 4, 2, 2, 4, 4, 1, 2, 10, 1, 24, 10, 27, 1, 14],
      },
      {
        dir: 'imitation-r5-student',
        featureSchema: 1,
        modelHash: '19a3c1564297c4e6a63505c507ca36c1c0df4b0146fe308ee24ecc3b8a5ce032',
        botHash: '194ad71d22fa180ae5f21f6214a07138584609169d05e4a923aeff2588650279',
        chosen: [0, 1, 3, 1, 1, 4, 4, 1, 4, 6, 4, 1, 2, 0, 1, 0, 0, 40, 1, 0],
      },
    ];
    for (const c of cases) {
      it(`[PPO-001] the ${c.dir} model (schema ${c.featureSchema}) loads without a value head with the same hash, same bot hash and same 20 recorded actions`, async () => {
        const model = loadImitationModel(fixtureJson(c.dir, 'model.json'));
        expect(model.featureSchema).toBe(c.featureSchema);
        expect(model.value).toBeUndefined();
        expect(Object.hasOwn(model, 'value')).toBe(false);
        expect(model.hash).toBe(c.modelHash);
        expect(makeImitationBot({ model }).describe().paramsHash).toBe(c.botHash);
        expect(await chosenIndices(model)).toEqual(c.chosen);
      }, 240_000);
    }

    it('[PPO-001] its combined forward returns the logits of scoreCandidates and value null', () => {
      const model = loadImitationModel(fixtureJson('imitation-parity-v2', 'model.json'));
      const ctx = Array.from({ length: CTX }, (_, i) => (i % 5) / 4);
      const cands = someCandidates();
      const r = forwardPolicyValue(ctx, cands, model);
      expect(r.value).toBeNull();
      expect(r.logits).toEqual(scoreCandidates(ctx, cands, model));
      expect(r.logits).toHaveLength(3);
    });
  });

  describe('[PPO-001] the value head is accepted and evaluated', () => {
    const value = { hidden: [2], layers: [{ weights: [[1, -1, 0.5], [0.25, 2, -1]], bias: [0.5, -3] }, { weights: [[0.5, 2]], bias: [0.25] }] };

    it('[PPO-001] the value is the hand-computed MLP over the context encoder output: relu on the hidden layer, linear last layer', () => {
      // ctx = [2.5, 0, 2]; hidden = relu([2.5 - 0 + 1 + 0.5, 0.625 + 0 - 2 - 3]) = relu([4, -4.375]) = [4, 0]; value = 0.5*4 + 2*0 + 0.25 = 2.25
      const model = loadImitationModel(handModel(value));
      expect(model.value!.hidden).toEqual([2]);
      expect(model.value!.layers).toHaveLength(2);
      expect(model.value!.layers[0]!.in).toBe(3);
      expect(model.value!.layers[0]!.out).toBe(2);
      expect(model.value!.layers[0]!.weight).toBeInstanceOf(Float32Array);
      expect(Array.from(model.value!.layers[0]!.weight)).toEqual([1, -1, 0.5, 0.25, 2, -1]); // row-major [out, in]
      const r = forwardPolicyValue(handContext(), someCandidates(), model);
      expect(r.value).toBe(2.25);
      expect(r.logits).toHaveLength(3);
    });

    it('[PPO-001] a negative value comes out negative (the last layer has no relu) and a linear head (no hidden layers) works', () => {
      const neg = { hidden: [2], layers: [value.layers[0], { weights: [[-1, 2]], bias: [0.25] }] };
      expect(forwardPolicyValue(handContext(), someCandidates(), loadImitationModel(handModel(neg))).value).toBe(-3.75);
      // ctx = [2.5, 0, 2]; 2*2.5 - 1*0 + 0.5*2 + 1 = 7
      const linear = { hidden: [], layers: [{ weights: [[2, -1, 0.5]], bias: [1] }] };
      expect(forwardPolicyValue(handContext(), someCandidates(), loadImitationModel(handModel(linear))).value).toBe(7);
    });

    it('[PPO-001] the logits are exactly those of the same model without the value head, and the value does not depend on the candidates (none at all gives the same value and no logits)', () => {
      const withHead = loadImitationModel(imitationModelJson({ featureSchema: 2, seed: 4, valueHidden: [6, 5] }));
      const without = loadImitationModel(imitationModelJson({ featureSchema: 2, seed: 4 }));
      const ctx = Array.from({ length: CTX }, (_, i) => ((i * 3) % 7) / 3);
      const cands = someCandidates();
      const a = forwardPolicyValue(ctx, cands, withHead);
      expect(a.logits).toEqual(scoreCandidates(ctx, cands, without));
      expect(a.logits).toEqual(scoreCandidates(ctx, cands, withHead));
      expect(typeof a.value).toBe('number');
      expect(Number.isFinite(a.value!)).toBe(true);
      expect(forwardPolicyValue(ctx, cands.slice(1), withHead).value).toBe(a.value);
      expect(forwardPolicyValue(ctx, [], withHead)).toEqual({ logits: [], value: a.value });
      expect(forwardPolicyValue(ctx, [], without)).toEqual({ logits: [], value: null });
      expect(new Set([a.value, forwardPolicyValue(ctx.map((x) => x + 0.7), cands, withHead).value]).size).toBe(2);
    });

    it('[PPO-001] the combined forward refuses a wrong context length and a bad candidate like scoreCandidates, scoring nothing', () => {
      const model = loadImitationModel(imitationModelJson({ featureSchema: 2, valueHidden: [4] }));
      expect(() => forwardPolicyValue(handContext().slice(1), someCandidates(), model)).toThrow(/context vector has length/);
      expect(() => forwardPolicyValue(handContext(), [{ typeIndex: 99, numeric: new Array<number>(CAND).fill(0) }], model)).toThrow(/typeIndex/);
    });

    it('[PPO-001] the value head is part of the model: it is in the weight count and the hash, and the loaded model is deep-frozen', () => {
      const withHead = loadImitationModel(imitationModelJson({ featureSchema: 2, seed: 4, valueHidden: [6] }));
      const without = loadImitationModel(imitationModelJson({ featureSchema: 2, seed: 4 }));
      expect(withHead.weightCount).toBe(without.weightCount + (8 * 6 + 6) + (6 * 1 + 1));
      expect(withHead.hash).not.toBe(without.hash);
      expect(Object.isFrozen(withHead.value)).toBe(true);
      expect(Object.isFrozen(withHead.value!.layers)).toBe(true);
      expect(Object.isFrozen(withHead.value!.hidden)).toBe(true);
      // one value weight changes the hash; key order does not
      const j = imitationModelJson({ featureSchema: 2, seed: 4, valueHidden: [6] }) as Json;
      const h0 = loadImitationModel(j).hash;
      j['value'].layers[0].weights[2][1] = Math.fround(j['value'].layers[0].weights[2][1] + 0.5);
      expect(loadImitationModel(j).hash).not.toBe(h0);
      const k = imitationModelJson({ featureSchema: 2, seed: 4, valueHidden: [6] }) as Json;
      const reversed = Object.fromEntries(Object.entries(k['value']).reverse());
      expect(loadImitationModel({ ...k, value: reversed }).hash).toBe(h0);
    });
  });

  describe('[PPO-001] the value head is validated at load (the first difference is named, nothing is scored)', () => {
    const good = (): Json => imitationModelJson({ featureSchema: 2, valueHidden: [4] }) as Json; // context embedding width 8, value 8 -> 4 -> 1
    it('[PPO-001] the good model loads', () => {
      expect(refusal(good())).toBe('');
    });

    it('[PPO-001] a first layer whose input width is not the context embedding width is refused naming both widths', () => {
      const j = good();
      j['value'].layers[0].weights = j['value'].layers[0].weights.map((row: number[]) => row.slice(0, 5));
      expect(refusal(j)).toMatch(/value\.layers\[0\]\.weights\[0\] has length 5, expected the context embedding width 8/);
      const wide = good();
      wide['value'].layers[0].weights = wide['value'].layers[0].weights.map((row: number[]) => [...row, 0.5]);
      expect(refusal(wide)).toMatch(/value\.layers\[0\]\.weights\[0\] has length 9, expected the context embedding width 8/);
    });

    it('[PPO-001] a last layer with two outputs is refused', () => {
      const j = good();
      j['value'].layers[1].weights.push([0, 0, 0, 0]);
      j['value'].layers[1].bias.push(0);
      expect(refusal(j)).toMatch(/value\.layers\[1\]\.weights has 2 rows, expected 1 \(the last layer has one output\)/);
    });

    it('[PPO-001] empty layers, missing layers and a layer count that does not match hidden are refused', () => {
      const a = good();
      a['value'].layers = [];
      expect(refusal(a)).toMatch(/value\.layers must be a non-empty array/);
      const b = good();
      delete b['value'].layers;
      expect(refusal(b)).toMatch(/value\.layers must be a non-empty array/);
      const c = good();
      c['value'].layers = [c['value'].layers[0]];
      expect(refusal(c)).toMatch(/value\.layers has 1 layers, expected 2 \(hidden has 1 entries plus the output layer\)/);
      const d = good();
      d['value'].hidden = [4, 3];
      expect(refusal(d)).toMatch(/value\.layers has 2 layers, expected 3/);
    });

    it('[PPO-001] a non-finite or non-float32 number anywhere in the value head is refused naming where', () => {
      for (const [label, bad] of [['NaN', NaN], ['Infinity', Infinity], ['-Infinity', -Infinity], ['null', null], ['a string', '0.5'], ['0.1 (not float32-exact)', 0.1], ['1e39 (float32 overflow)', 1e39]] as const) {
        const w = good();
        w['value'].layers[0].weights[1][2] = bad;
        expect(refusal(w), `weight ${label}`).toMatch(/value\.layers\[0\]\.weights\[1\]\[2\] is /);
        const b = good();
        b['value'].layers[1].bias[0] = bad;
        expect(refusal(b), `bias ${label}`).toMatch(/value\.layers\[1\]\.bias\[0\] is /);
      }
      // JSON cannot carry NaN or Infinity; a huge exponent parses to Infinity
      const text = JSON.stringify(good()).replace(/("value":\{"hidden":\[4\],"layers":\[\{"weights":\[\[)([^,\]]+)/, '$11e999');
      expect(text).toContain('1e999');
      expect(refusal(JSON.parse(text))).toMatch(/value\.layers\[0\]\.weights\[0\]\[0\] is not a finite number/);
    });

    it('[PPO-001] a value that is not an object is refused', () => {
      for (const v of [null, [], 3, 'x', true]) {
        expect(refusal({ ...good(), value: v }), JSON.stringify(v)).toMatch(/value must be an object/);
      }
    });

    it('[PPO-001] weight rows of inconsistent lengths, a bad bias and a bad row are refused naming the row', () => {
      const a = good();
      a['value'].layers[0].weights[2] = a['value'].layers[0].weights[2].slice(1);
      expect(refusal(a)).toMatch(/value\.layers\[0\]\.weights\[2\] has length 7, expected the context embedding width 8/);
      const b = good();
      b['value'].layers[1].weights[0] = [0.5, 0.5, 0.5];
      expect(refusal(b)).toMatch(/value\.layers\[1\]\.weights\[0\] has length 3, expected the previous layer width 4/);
      const c = good();
      c['value'].layers[0].bias = [0, 0, 0];
      expect(refusal(c)).toMatch(/value\.layers\[0\]\.bias has length 3, expected 4/);
      const d = good();
      d['value'].layers[0].weights[1] = 'row';
      expect(refusal(d)).toMatch(/value\.layers\[0\]\.weights\[1\] must be an array of 8 numbers/);
      const e = good();
      e['value'].layers[0].weights = 'w';
      expect(refusal(e)).toMatch(/value\.layers\[0\]\.weights must be an array of 4 rows/);
      const f = good();
      f['value'].layers[0] = 5;
      expect(refusal(f)).toMatch(/value\.layers\[0\] must be an object \{weights, bias\}/);
    });

    it('[PPO-001] a bad hidden list is refused, and so is a value head that makes the model larger than the weight limit (before any row is read)', () => {
      for (const h of [undefined, 4, [0], [2.5], [-1], ['4'], [4, 'x']]) {
        const j = good();
        j['value'].hidden = h;
        expect(refusal(j), JSON.stringify(h)).toMatch(/value\.hidden/);
      }
      const big = good();
      big['value'] = { hidden: [100000], layers: [] };
      expect(refusal(big)).toMatch(/more than the limit of 200000/);
    });

    it('[PPO-001] a model with a value head of the right shape built by valueSectionJson loads for several widths', () => {
      for (const hidden of [[], [1], [8, 8], [3, 5, 2]]) {
        const m = loadImitationModel(imitationModelJson({ featureSchema: 2, valueHidden: hidden }));
        expect(m.value!.layers).toHaveLength(hidden.length + 1);
        expect(m.value!.layers[m.value!.layers.length - 1]!.out).toBe(1);
        expect(valueSectionJson(8, hidden).layers).toHaveLength(hidden.length + 1);
      }
    });
  });

  describe('[PPO-001] the imit bot ignores the value head', () => {
    it('[PPO-001] the same actions with and without a value head on 20 positions (greedy and sampled), and the bot hash differs', async () => {
      const withHead = loadImitationModel(imitationModelJson({ featureSchema: 2, seed: 5, valueHidden: [8, 4] }));
      const without = loadImitationModel(imitationModelJson({ featureSchema: 2, seed: 5 }));
      const greedy = await chosenIndices(without);
      expect(await chosenIndices(withHead)).toEqual(greedy);
      expect(new Set(greedy).size).toBeGreaterThan(1);
      expect(await chosenIndices(withHead, 1)).toEqual(await chosenIndices(without, 1));
      const hash = (m: ImitationModel): string => makeImitationBot({ model: m }).describe().paramsHash;
      expect(hash(withHead)).not.toBe(hash(without));
      expect(withHead.hash).not.toBe(without.hash);
      const other = loadImitationModel(imitationModelJson({ featureSchema: 2, seed: 5, valueHidden: [8, 5] }));
      expect(hash(other)).not.toBe(hash(withHead));
    }, 240_000);

    it('[PPO-001] the bot does not call the value head: its default scorer is scoreCandidates (the logits of the head model)', async () => {
      const model = loadImitationModel(imitationModelJson({ featureSchema: 2, seed: 5, valueHidden: [4] }));
      let calls = 0;
      const bot = makeImitationBot({ model }, { score: (c, k, m) => { calls++; return scoreCandidates(c, k, m); } });
      const p = (await positions('sk-s7', 1, { seed: 'imd' }))[0]!;
      const s = await bot.start({ scenario: scenarioById('sk-s7')!, side: p.side, engine: p.engine, seed: 'imf-002' });
      await s.choose({ view: p.view, legal: p.legal, rand: rngFor('imf-002', p.side, 'imit-test'), signal: ctrl.signal });
      expect(calls).toBe(p.legal.length === 1 ? 0 : 1);
    });
  });
});
