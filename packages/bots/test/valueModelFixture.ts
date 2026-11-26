import { VALUE_FEATURE_NAMES } from '../src/search/value';

/** A valid model JSON for the current feature list: zero weights and means, unit scales, `overrides` applied on top. */
export function modelJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const n = VALUE_FEATURE_NAMES.length;
  return {
    schema: 1,
    featureNames: [...VALUE_FEATURE_NAMES],
    mean: new Array<number>(n).fill(0),
    scale: new Array<number>(n).fill(1),
    weights: new Array<number>(n).fill(0),
    bias: 0,
    provenance: { dataHash: 'd'.repeat(64), seedPrefix: 'r4', games: 10, rows: 40, lambda: 1, trainerCommit: 'abc1234', enginePin: 'e'.repeat(40) },
    ...overrides,
  };
}
