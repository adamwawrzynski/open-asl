import { describe, expect, it } from 'vitest';
import { loadValueModel, VALUE_FEATURE_NAMES } from '../src/search/value';
import { modelJson } from './valueModelFixture';

describe('[VAL-003] model artifact and loader', () => {
  it('[VAL-003] a valid model loads, is frozen and carries its content and a hash', () => {
    const json = modelJson({ bias: 0.25, weights: VALUE_FEATURE_NAMES.map((_, i) => i / 10) });
    const m = loadValueModel(json);
    expect(m.schema).toBe(1);
    expect(m.featureNames).toEqual([...VALUE_FEATURE_NAMES]);
    expect(m.bias).toBe(0.25);
    expect(m.weights[3]).toBe(0.3);
    expect(m.provenance.seedPrefix).toBe('r4');
    expect(m.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.isFrozen(m)).toBe(true);
    for (const a of [m.featureNames, m.mean, m.scale, m.weights, m.provenance]) expect(Object.isFrozen(a)).toBe(true);
  });

  it('[VAL-003] the loaded model does not alias the input JSON', () => {
    const json = modelJson();
    const m = loadValueModel(json);
    (json['weights'] as number[])[0] = 9;
    expect(m.weights[0]).toBe(0);
  });

  it('[VAL-003] feature list mismatch: a permutation of the names is rejected and the first differing feature is named', () => {
    const names = [...VALUE_FEATURE_NAMES];
    [names[1], names[2]] = [names[2]!, names[1]!];
    expect(() => loadValueModel(modelJson({ featureNames: names }))).toThrow(/'M'|"M"|\bM\b/);
    try {
      loadValueModel(modelJson({ featureNames: names }));
    } catch (e) {
      expect((e as Error).message).toContain('feature 1');
      expect((e as Error).message).toContain(VALUE_FEATURE_NAMES[1]);
      expect((e as Error).message).toContain(names[1]!);
    }
  });

  it('[VAL-003] feature names that differ in content (a renamed, a missing or an extra feature) are rejected', () => {
    const renamed = [...VALUE_FEATURE_NAMES];
    renamed[5] = 'aAttX';
    expect(() => loadValueModel(modelJson({ featureNames: renamed }))).toThrow(/aAttX/);
    expect(() => loadValueModel(modelJson({ featureNames: VALUE_FEATURE_NAMES.slice(0, -1) }))).toThrow(/feature/);
    expect(() => loadValueModel(modelJson({ featureNames: [...VALUE_FEATURE_NAMES, 'extra'] }))).toThrow(/extra/);
  });

  it('[VAL-003] an unknown schema is rejected, whatever else is valid', () => {
    for (const schema of [0, 2, '1', 1.5, undefined, null]) expect(() => loadValueModel(modelJson({ schema }))).toThrow(/schema/);
  });

  it('[VAL-003] a weights, mean or scale array of the wrong length is rejected, naming it', () => {
    const n = VALUE_FEATURE_NAMES.length;
    for (const key of ['weights', 'mean', 'scale']) {
      expect(() => loadValueModel(modelJson({ [key]: new Array<number>(n - 1).fill(1) }))).toThrow(new RegExp(key));
      expect(() => loadValueModel(modelJson({ [key]: new Array<number>(n + 1).fill(1) }))).toThrow(new RegExp(key));
      expect(() => loadValueModel(modelJson({ [key]: undefined }))).toThrow(new RegExp(key));
    }
  });

  it('[VAL-003] a non-finite or non-number entry, bias, or a scale of 0 is rejected', () => {
    const n = VALUE_FEATURE_NAMES.length;
    const withAt = (i: number, v: unknown): unknown[] => {
      const a: unknown[] = new Array<number>(n).fill(1);
      a[i] = v;
      return a;
    };
    for (const bad of [NaN, Infinity, -Infinity, '1', null]) {
      for (const key of ['weights', 'mean', 'scale']) expect(() => loadValueModel(modelJson({ [key]: withAt(4, bad) }))).toThrow(new RegExp(key));
      expect(() => loadValueModel(modelJson({ bias: bad }))).toThrow(/bias/);
    }
    expect(() => loadValueModel(modelJson({ scale: withAt(2, 0) }))).toThrow(/scale/);
    expect(() => loadValueModel(modelJson({ scale: withAt(2, -0) }))).toThrow(/scale/);
    // A negative non-zero scale is finite and non-zero: accepted.
    expect(() => loadValueModel(modelJson({ scale: withAt(2, -2) }))).not.toThrow();
  });

  it('[VAL-003] provenance must have the listed keys with the right types', () => {
    const good = modelJson()['provenance'] as Record<string, unknown>;
    for (const key of Object.keys(good)) {
      const missing = { ...good };
      delete missing[key];
      expect(() => loadValueModel(modelJson({ provenance: missing }))).toThrow(new RegExp(`provenance.*${key}|${key}.*provenance`));
      const wrongType = { ...good, [key]: typeof good[key] === 'string' ? 5 : 'x' };
      expect(() => loadValueModel(modelJson({ provenance: wrongType }))).toThrow(new RegExp(key));
    }
    expect(() => loadValueModel(modelJson({ provenance: undefined }))).toThrow(/provenance/);
    expect(() => loadValueModel(modelJson({ provenance: [] }))).toThrow(/provenance/);
    expect(() => loadValueModel(modelJson({ provenance: { ...good, lambda: NaN } }))).toThrow(/lambda/);
  });

  it('[VAL-003] a document that is not an object is rejected', () => {
    for (const bad of [null, undefined, 3, 'x', []]) expect(() => loadValueModel(bad)).toThrow(/model/);
  });

  it('[VAL-003] stable hash: the same model with its keys in another order has the same hash; a changed weight changes it', () => {
    const json = modelJson({ bias: 0.5 });
    const reordered: Record<string, unknown> = {};
    for (const k of Object.keys(json).reverse()) reordered[k] = json[k];
    const prov = reordered['provenance'] as Record<string, unknown>;
    reordered['provenance'] = Object.fromEntries(Object.entries(prov).reverse());
    expect(Object.keys(reordered)).not.toEqual(Object.keys(json));
    expect(loadValueModel(reordered).hash).toBe(loadValueModel(json).hash);
    expect(loadValueModel(JSON.parse(JSON.stringify(json))).hash).toBe(loadValueModel(json).hash);
    const w = (json['weights'] as number[]).slice();
    w[0] = 1e-9;
    expect(loadValueModel(modelJson({ bias: 0.5, weights: w })).hash).not.toBe(loadValueModel(json).hash);
    expect(loadValueModel(modelJson({ bias: 0.5001 })).hash).not.toBe(loadValueModel(json).hash);
  });
});
