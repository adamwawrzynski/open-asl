import { describe, expect, it } from 'vitest';
import { PLAYABLE_SCENARIOS, scenariosOfRuleset } from '@asl/content';
import { H2_EXCLUDED, isExcluded } from '../src/heuristic2/excluded';
import { attackerOf } from './harness';

const scenarios = scenariosOfRuleset('starter-kit', PLAYABLE_SCENARIOS);

describe('H2_EXCLUDED', () => {
  it('names only starter-kit scenarios, and only their attacker side', () => {
    for (const e of H2_EXCLUDED) {
      const sc = scenarios.find((s) => s.id === e.scenario);
      expect(sc, `unknown scenario ${e.scenario}`).toBeDefined();
      expect(e.side).toBe(attackerOf(sc!));
    }
  });

  it('gives a reason and evidence for every entry', () => {
    for (const e of H2_EXCLUDED) {
      expect(e.reason.trim().length).toBeGreaterThan(0);
      expect(e.evidence.trim().length).toBeGreaterThan(0);
    }
  });

  it('has no duplicate (scenario, side)', () => {
    const keys = H2_EXCLUDED.map((e) => `${e.scenario}|${e.side}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('flags the measured exclusions and not an ordinary scenario', () => {
    // sk-s34 was a suspect, but measured feasible (10/10 vs pass): not excluded.
    expect(isExcluded('sk-s34', 'ge')).toBe(false);
    // sk-s36 was excluded while the entry-MF rules bug existed; fixed, and measured feasible.
    expect(isExcluded('sk-s36', 'ru')).toBe(false);
    expect(isExcluded('lma-5', 'am')).toBe(true);
    expect(isExcluded('sk-s32', 'ge')).toBe(true);
    expect(isExcluded('sk-s7', 'am')).toBe(false);
  });

  it('isExcluded is false for the defender side of an excluded scenario', () => {
    expect(isExcluded('sk-s32', 'ru')).toBe(false);
  });
});
