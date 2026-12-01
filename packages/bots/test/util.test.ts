import { describe, expect, it } from 'vitest';
import type { Action } from '@asl/engine';
import { END_TYPES, isEndAction, paramsHash, rngFor } from '../src/util';

const take = (r: () => number, n: number) => Array.from({ length: n }, () => r());

describe('rngFor', () => {
  it('is deterministic for identical arguments', () => {
    expect(take(rngFor('s', 'am', 'random'), 5)).toEqual(take(rngFor('s', 'am', 'random'), 5));
  });

  it('changes the sequence when any argument changes', () => {
    const base = take(rngFor('s', 'am', 'random'), 5);
    expect(take(rngFor('t', 'am', 'random'), 5)).not.toEqual(base);
    expect(take(rngFor('s', 'ge', 'random'), 5)).not.toEqual(base);
    expect(take(rngFor('s', 'am', 'greedy'), 5)).not.toEqual(base);
  });

  it('yields values in [0, 1)', () => {
    for (const v of take(rngFor('s', 'am', 'random'), 1000)) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});

describe('paramsHash', () => {
  it('ignores key order and distinguishes values', () => {
    expect(paramsHash({ a: 1, b: 2 })).toBe(paramsHash({ b: 2, a: 1 }));
    expect(paramsHash({ a: 1, b: 2 })).not.toBe(paramsHash({ a: 1, b: 3 }));
  });
});

describe('isEndAction', () => {
  it('recognises the end-of-step action types', () => {
    expect(END_TYPES).toEqual(['endPhase', 'defPass', 'move.end']);
    const end: Action = { type: 'endPhase', side: 'am', decisionId: 'd1' };
    expect(isEndAction(end)).toBe(true);
    expect(isEndAction({ type: 'defPass', side: 'am', decisionId: 'd1' })).toBe(true);
    expect(isEndAction({ type: 'move.end', side: 'am', decisionId: 'd1' })).toBe(true);
  });

  it('rejects other actions', () => {
    expect(isEndAction({ type: 'fire', side: 'am', decisionId: 'd1', target: 'x' })).toBe(false);
  });
});
