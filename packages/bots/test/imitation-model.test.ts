import { describe, expect, it } from 'vitest';
import { ACTION_TYPES, CANDIDATE_FEATURE_NAMES, CONTEXT_FEATURE_NAMES, loadImitationModel } from '../src/imitation';
import { imitationModelJson, type FixtureTensor } from './imitationModelFixture';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const fresh = (): Json => imitationModelJson() as Json;
const tensor = (j: Json, name: string): FixtureTensor => j['weights'][name] as FixtureTensor;

function reverseKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(reverseKeys);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).reverse()) out[k] = reverseKeys((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

describe('[IMP-002] model artifact and loader', () => {
  it('[IMP-002] a valid model loads and carries its content, float32 tensors and a hash', () => {
    const j = fresh();
    const m = loadImitationModel(j);
    expect(m.schema).toBe(1);
    expect(m.actionTypes).toEqual([...ACTION_TYPES]);
    expect(m.contextFeatureNames).toEqual([...CONTEXT_FEATURE_NAMES]);
    expect(m.candidateFeatureNames).toEqual([...CANDIDATE_FEATURE_NAMES]);
    expect(m.contextEncoder.length).toBe(2);
    expect(m.contextEncoder[0]!.in).toBe(CONTEXT_FEATURE_NAMES.length);
    expect(m.contextEncoder[0]!.weight).toBeInstanceOf(Float32Array);
    expect(Array.from(m.contextEncoder[0]!.weight)).toEqual(tensor(j, 'contextEncoder.0.weight').data);
    expect(m.typeEmbedding.vocab).toBe(ACTION_TYPES.length);
    expect(m.head[m.head.length - 1]!.out).toBe(1);
    expect(m.provenance.seedPrefix).toBe('r5');
    expect(m.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(m.weightCount).toBeGreaterThan(0);
  });

  it('[IMP-002] the loaded model does not alias the input JSON', () => {
    const j = fresh();
    const m = loadImitationModel(j);
    const before = m.head[0]!.weight[0];
    tensor(j, 'head.0.weight').data[0] = 9;
    expect(m.head[0]!.weight[0]).toBe(before);
  });

  it('[IMP-002] vocabulary mismatch: loading throws and names the first differing type', () => {
    const j = fresh();
    j['actionTypes'][5] = 'zzz.bogus';
    j['actionTypes'][9] = 'yyy.other';
    expect(() => loadImitationModel(j)).toThrow(Error);
    try {
      loadImitationModel(j);
      expect.unreachable();
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain('5');
      expect(msg).toContain('zzz.bogus');
      expect(msg).toContain(ACTION_TYPES[5]!);
      expect(msg).not.toContain('yyy.other');
    }
  });

  it('[IMP-002] a type list that is shorter or longer is rejected naming the first difference', () => {
    const shorter = fresh();
    shorter['actionTypes'] = shorter['actionTypes'].slice(0, 10);
    expect(() => loadImitationModel(shorter)).toThrow(new RegExp(`actionTypes.*10.*${ACTION_TYPES[10]!.replace('.', '\\.')}`));
    const longer = fresh();
    longer['actionTypes'].push('extra');
    expect(() => loadImitationModel(longer)).toThrow(/extra/);
  });

  it('[IMP-002] feature name lists, featureSchema and schema must equal the code', () => {
    const c = fresh();
    c['contextFeatureNames'][3] = 'bogusCtx';
    expect(() => loadImitationModel(c)).toThrow(/contextFeatureNames.*3.*bogusCtx/);
    const d = fresh();
    d['candidateFeatureNames'][2] = 'bogusCand';
    expect(() => loadImitationModel(d)).toThrow(/candidateFeatureNames.*2.*bogusCand/);
    expect(() => loadImitationModel({ ...fresh(), featureSchema: 2 })).toThrow(/featureSchema/);
    expect(() => loadImitationModel({ ...fresh(), schema: 2 })).toThrow(/schema/);
    expect(() => loadImitationModel(null)).toThrow(/object/);
    expect(() => loadImitationModel([])).toThrow(/object/);
  });

  it('[IMP-002] shape mismatch: a tensor of the wrong shape or data length is rejected', () => {
    const a = fresh();
    tensor(a, 'contextEncoder.1.weight').shape = [8, 17];
    expect(() => loadImitationModel(a)).toThrow(/contextEncoder\.1\.weight.*shape/);
    const b = fresh();
    tensor(b, 'head.0.bias').data.pop();
    expect(() => loadImitationModel(b)).toThrow(/head\.0\.bias.*length/);
    const c = fresh();
    delete c['weights']['typeEmbedding.weight'];
    expect(() => loadImitationModel(c)).toThrow(/typeEmbedding\.weight.*missing/);
  });

  it('[IMP-002] a non-finite or non-numeric value is rejected and no model is returned', () => {
    for (const bad of [NaN, Infinity, -Infinity, '0.5', null]) {
      const j = fresh();
      tensor(j, 'candidateEncoder.0.weight').data[7] = bad as number;
      let model: unknown;
      expect(() => {
        model = loadImitationModel(j);
      }).toThrow(/candidateEncoder\.0\.weight/);
      expect(model).toBeUndefined();
    }
    const n = fresh();
    n['normalization']['context']['mean'][1] = NaN;
    expect(() => loadImitationModel(n)).toThrow(/normalization/);
    const s = fresh();
    s['normalization']['candidate']['std'][0] = Infinity;
    expect(() => loadImitationModel(s)).toThrow(/normalization/);
  });

  it('[IMP-002] normalization lengths must equal the dimensions', () => {
    const j = fresh();
    j['normalization']['context']['std'].pop();
    expect(() => loadImitationModel(j)).toThrow(/normalization\.context\.std/);
  });

  it('[IMP-002] a broken layer chain is rejected', () => {
    const a = fresh();
    a['architecture']['contextEncoder'][1]['in'] = 15;
    expect(() => loadImitationModel(a)).toThrow(/contextEncoder/);
    const b = fresh();
    b['architecture']['head'][0]['in'] += 1;
    expect(() => loadImitationModel(b)).toThrow(/head/);
    const c = fresh();
    c['architecture']['head'][c['architecture']['head'].length - 1]['out'] = 2;
    expect(() => loadImitationModel(c)).toThrow(/head.*1/);
    const d = fresh();
    d['architecture']['contextEncoder'][0]['in'] = CONTEXT_FEATURE_NAMES.length - 1;
    expect(() => loadImitationModel(d)).toThrow(/contextEncoder/);
    const e = fresh();
    e['architecture']['candidateEncoder'][0]['in'] = CANDIDATE_FEATURE_NAMES.length + 1;
    expect(() => loadImitationModel(e)).toThrow(/candidateEncoder/);
    const f = fresh();
    f['architecture']['typeEmbedding']['vocab'] = ACTION_TYPES.length - 1;
    expect(() => loadImitationModel(f)).toThrow(/typeEmbedding/);
    const g = fresh();
    g['architecture']['activation'] = 'tanh';
    expect(() => loadImitationModel(g)).toThrow(/activation/);
    const h = fresh();
    h['architecture']['contextEncoder'] = [];
    expect(() => loadImitationModel(h)).toThrow(/contextEncoder/);
  });

  it('[IMP-002] an unknown extra tensor is rejected', () => {
    const j = fresh();
    j['weights']['head.9.weight'] = { shape: [1], data: [0] };
    expect(() => loadImitationModel(j)).toThrow(/head\.9\.weight/);
  });

  it('[IMP-002] provenance must be well formed', () => {
    const j = fresh();
    delete j['provenance']['configHash'];
    expect(() => loadImitationModel(j)).toThrow(/provenance\.configHash/);
    const k = fresh();
    k['provenance']['games'] = 'ten';
    expect(() => loadImitationModel(k)).toThrow(/provenance\.games/);
  });

  it('[IMP-002] the hash is stable for any key order and changes with one weight', () => {
    const j = fresh();
    const h = loadImitationModel(j).hash;
    expect(loadImitationModel(reverseKeys(j)).hash).toBe(h);
    expect(loadImitationModel(fresh()).hash).toBe(h);
    const k = fresh();
    const d = tensor(k, 'head.0.weight').data;
    d[3] = Math.fround(d[3]! + 0.25);
    expect(loadImitationModel(k).hash).not.toBe(h);
    const p = fresh();
    p['provenance']['games'] = 11;
    expect(loadImitationModel(p).hash).not.toBe(h);
  });

  it('[IMP-002] the result is deep-frozen (containers; typed-array elements cannot be frozen)', () => {
    const m = loadImitationModel(fresh());
    expect(Object.isFrozen(m)).toBe(true);
    for (const x of [m.actionTypes, m.contextFeatureNames, m.candidateFeatureNames, m.normalization, m.normalization.context, m.normalization.candidate,
      m.normalization.context.mean, m.normalization.candidate.std, m.contextEncoder, m.contextEncoder[0], m.typeEmbedding, m.candidateEncoder,
      m.candidateEncoder[0], m.head, m.head[0], m.provenance, m.provenance.libraries]) {
      expect(Object.isFrozen(x)).toBe(true);
    }
    expect(() => {
      (m as unknown as Json)['hash'] = 'x';
    }).toThrow(TypeError);
    expect(() => {
      (m.head as unknown as unknown[]).push({});
    }).toThrow(TypeError);
    expect(() => {
      (m.contextEncoder[0] as unknown as Json)['out'] = 1;
    }).toThrow(TypeError);
    expect(() => {
      (m.provenance.libraries as Json)['torch'] = '9';
    }).toThrow(TypeError);
  });
});

/** Rewrites a tensor to `shape` (zero data of the right length), so it MATCHES a deliberately broken architecture. */
function retensor(j: Json, name: string, shape: number[]): void {
  j['weights'][name] = { shape, data: new Array<number>(shape.reduce((a, b) => a * b, 1)).fill(0) };
}

describe('[IMP-002] architecture chain (tensors match the broken architecture, so only the chain check can refuse)', () => {
  const C = CONTEXT_FEATURE_NAMES.length;
  const D = CANDIDATE_FEATURE_NAMES.length;

  it('[IMP-002] a layer whose in is not the previous out is refused naming the layer, the actual and the expected value', () => {
    const j = fresh(); // contextEncoder: C -> 16 -> 8
    j['architecture']['contextEncoder'][1]['in'] = 15;
    retensor(j, 'contextEncoder.1.weight', [8, 15]);
    expect(() => loadImitationModel(j)).toThrow(/architecture\.contextEncoder\[1\]\.in is 15, expected the previous out 16/);
    const k = fresh(); // candidateEncoder: D -> 16 -> 8
    k['architecture']['candidateEncoder'][1]['in'] = 17;
    retensor(k, 'candidateEncoder.1.weight', [8, 17]);
    expect(() => loadImitationModel(k)).toThrow(/architecture\.candidateEncoder\[1\]\.in is 17, expected the previous out 16/);
    const h = imitationModelJson({ headHidden: [16, 12] }) as Json; // head: 20 -> 16 -> 12 -> 1
    h['architecture']['head'][2]['in'] = 13;
    retensor(h, 'head.2.weight', [1, 13]);
    expect(() => loadImitationModel(h)).toThrow(/architecture\.head\[2\]\.in is 13, expected the previous out 12/);
  });

  it('[IMP-002] the first context encoder layer must take the context length', () => {
    const j = fresh();
    j['architecture']['contextEncoder'][0]['in'] = C - 1;
    retensor(j, 'contextEncoder.0.weight', [16, C - 1]);
    expect(() => loadImitationModel(j)).toThrow(new RegExp(`architecture\\.contextEncoder\\[0\\]\\.in is ${C - 1}, expected the context length ${C}`));
  });

  it('[IMP-002] the first candidate encoder layer must take the candidate numeric length', () => {
    const j = fresh();
    j['architecture']['candidateEncoder'][0]['in'] = D + 1;
    retensor(j, 'candidateEncoder.0.weight', [16, D + 1]);
    expect(() => loadImitationModel(j)).toThrow(new RegExp(`architecture\\.candidateEncoder\\[0\\]\\.in is ${D + 1}, expected the candidate numeric length ${D}`));
  });

  it('[IMP-002] the head input must be context encoder out + embedding dim + candidate encoder out', () => {
    const j = fresh(); // 8 + 4 + 8 = 20
    j['architecture']['head'][0]['in'] = 16; // forgot the embedding
    retensor(j, 'head.0.weight', [16, 16]);
    expect(() => loadImitationModel(j)).toThrow(
      /architecture\.head\[0\]\.in is 16, expected contextEncoder out \+ embedding dim \+ candidateEncoder out = 20/,
    );
  });

  it('[IMP-002] the last head layer must have out 1', () => {
    const j = fresh();
    j['architecture']['head'][1]['out'] = 2;
    retensor(j, 'head.1.weight', [2, 16]);
    retensor(j, 'head.1.bias', [2]);
    expect(() => loadImitationModel(j)).toThrow(/architecture\.head last layer out is 2, expected 1/);
  });
});

describe('[IMP-002] values are float32-exact', () => {
  it('[IMP-002] a tensor value outside the float32 range or below its resolution is refused and named', () => {
    for (const bad of [1e39, -1e39]) {
      const j = fresh();
      tensor(j, 'head.0.bias').data[2] = bad;
      expect(() => loadImitationModel(j)).toThrow(/head\.0\.bias.*data\[2\].*outside the float32 range/);
    }
    const u = fresh();
    tensor(u, 'head.0.bias').data[2] = 1e-50; // underflows to 0 in float32
    expect(() => loadImitationModel(u)).toThrow(/head\.0\.bias.*data\[2\].*float32-exact/);
  });

  it('[IMP-002] a tensor value that is not exactly a float32 (0.1) is refused with a float32-exact message; Math.fround(0.1) loads', () => {
    const j = fresh();
    tensor(j, 'typeEmbedding.weight').data[5] = 0.1;
    expect(() => loadImitationModel(j)).toThrow(/typeEmbedding\.weight.*data\[5\].*float32-exact/);
    tensor(j, 'typeEmbedding.weight').data[5] = Math.fround(0.1);
    const m = loadImitationModel(j);
    expect(m.typeEmbedding.weight[5]).toBe(Math.fround(0.1));
    expect(m.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('[IMP-002] the normalization mean and std follow the same rule', () => {
    for (const [which, key, label] of [['context', 'mean', 'normalization.context.mean'], ['context', 'std', 'normalization.context.std'],
      ['candidate', 'mean', 'normalization.candidate.mean'], ['candidate', 'std', 'normalization.candidate.std']] as const) {
      for (const bad of [0.1, 1e39, 1e-50]) {
        const j = fresh();
        j['normalization'][which][key][3] = bad;
        expect(() => loadImitationModel(j)).toThrow(new RegExp(`${label.replace(/\./g, '\\.')}\\[3\\].*float32`));
      }
      const ok = fresh();
      ok['normalization'][which][key][3] = Math.fround(0.1);
      expect(() => loadImitationModel(ok)).not.toThrow();
    }
    const j = fresh();
    j['normalization']['context']['mean'][3] = 0.1;
    expect(() => loadImitationModel(j)).toThrow(/float32-exact/);
  });
});

describe('[IMP-005] size limit of the model', () => {
  it('[IMP-005] a model within the limit loads and reports its weight count', () => {
    const m = loadImitationModel(fresh());
    let count = 0;
    for (const l of [...m.contextEncoder, ...m.candidateEncoder, ...m.head]) count += l.weight.length + l.bias.length;
    count += m.typeEmbedding.weight.length;
    expect(m.weightCount).toBe(count);
  });

  it('[IMP-005] more than 200000 weights is rejected and the count is named', () => {
    // a complete model (real zero weights) that is only too large
    const j = imitationModelJson({ zero: true, contextHidden: [500, 500] }) as Json;
    const count = (Object.values(j['weights']) as FixtureTensor[]).reduce((a, t) => a + t.data.length, 0);
    expect(count).toBeGreaterThan(200000);
    expect(() => loadImitationModel(j)).toThrow(new RegExp(`200000.*${count}|${count}.*200000`));
  });

  it('[IMP-005] the size limit is checked before the tensors are read (a cheap oversized model is enough)', () => {
    const j = fresh();
    j['architecture']['contextEncoder'][1] = { in: 16, out: 100000 };
    j['architecture']['head'][0]['in'] = 100000 + 4 + 8; // a consistent chain, only too large
    j['weights'] = {};
    expect(() => loadImitationModel(j)).toThrow(/200000/);
  });
});
