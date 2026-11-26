import { describe, expect, it } from 'vitest';
import { SHIPPED_LEVELS, withheldFor } from '../src/ai/levels';
import { WITHHELD_BOTS } from '../src/ai/withheldBots';

describe('the list of withheld bots [APP-006]', () => {
  it('is the list the shipped setup consults; it is empty since the owner offers mcts2 despite the measured overruns (known-slow list, task D)', () => {
    expect(WITHHELD_BOTS).toEqual([]);
    expect(SHIPPED_LEVELS.withheld).toBe(WITHHELD_BOTS);
  });

  it('every entry names a bot once and gives a reason (a build-time check for whoever adds one)', () => {
    expect(new Set(WITHHELD_BOTS.map((w) => w.id)).size).toBe(WITHHELD_BOTS.length);
    for (const w of WITHHELD_BOTS) {
      expect(w.id).not.toBe('');
      expect(w.reason.trim()).not.toBe('');
      expect(withheldFor(w.id, SHIPPED_LEVELS)).toEqual(w);
    }
  });
});
