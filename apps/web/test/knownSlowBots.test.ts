import { describe, expect, it } from 'vitest';
import { SHIPPED_LEVELS, boundDecision, buildLevelBot, knownSlow, knownSlowFor, levelsFor, withheldFor, type LevelSetup } from '../src/ai/levels';
import { KNOWN_SLOW_BOTS } from '../src/ai/knownSlowBots';
import { WITHHELD_BOTS } from '../src/ai/withheldBots';
import { MCTS2_LEVELS } from '../src/ai/levelTables';
import { FALLBACK_CELLS, SEARCH_CELLS, fallbackSlices, slicesByLevel } from '../src/ai/levelSlices';
import { computerBotChoice } from '../src/ai/remoteBots';

/** The owner's decision of 2026-11-26 (app-search-bots, APP-005/APP-006 exception): `mcts2` is offered although it overruns the bound. */
describe('the list of known-slow bots [APP-006]', () => {
  it('is the list the shipped setup consults and holds exactly mcts2, with its measured maximum and a reason', () => {
    expect(KNOWN_SLOW_BOTS.map((k) => k.id)).toEqual(['mcts2']);
    expect(SHIPPED_LEVELS.knownSlow).toBe(KNOWN_SLOW_BOTS);
    const entry = knownSlowFor('mcts2', SHIPPED_LEVELS)!;
    const all = [...SEARCH_CELLS, ...FALLBACK_CELLS];
    expect(entry.maxMs).toBe(Math.max(...all.flatMap((c) => [c.maxMs, c.startMs])));
    expect(entry.maxMs).toBeGreaterThan(2000);
    expect(entry.reason.trim()).not.toBe('');
    expect(entry.reason).toContain('user decision 2026-11-26');
    expect(knownSlowFor('heuristic2', SHIPPED_LEVELS)).toBeUndefined();
  });

  it('is the exemption that offers every bot the bound decides to withhold: each such bot is in exactly one of the two lists', () => {
    const decision = boundDecision('mcts2', MCTS2_LEVELS, slicesByLevel(SEARCH_CELLS), { fallbackSlices: fallbackSlices(FALLBACK_CELLS) });
    expect(decision.kind).toBe('withheld');
    const inWithheld = WITHHELD_BOTS.some((w) => w.id === 'mcts2');
    const inKnownSlow = KNOWN_SLOW_BOTS.some((k) => k.id === 'mcts2');
    expect(inWithheld).toBe(false);
    expect(inKnownSlow).toBe(true);
    for (const k of KNOWN_SLOW_BOTS) expect(WITHHELD_BOTS.some((w) => w.id === k.id), k.id).toBe(false);
  });

  it('offers mcts2: it has levels and builds a bot, the default opponent is unchanged', () => {
    expect(levelsFor('mcts2')).toBe(MCTS2_LEVELS);
    expect(buildLevelBot('mcts2', 'fast', SHIPPED_LEVELS, 'sk-s7')).not.toBeNull();
    expect(withheldFor('mcts2')).toBeUndefined();
    expect(computerBotChoice()).not.toBe('mcts2');
  });

  it('an entry needs a reason; a setup without the list has none (dormant as before)', () => {
    expect(() => knownSlow('mcts2', 2800, '  ')).toThrow(/reason/);
    expect(knownSlow('mcts2', 2800, 'slow')).toEqual({ id: 'mcts2', maxMs: 2800, reason: 'slow' });
    const bare: LevelSetup = { tables: {}, deps: null, withheld: [] };
    expect(knownSlowFor('mcts2', bare)).toBeUndefined();
    expect(() => knownSlowFor('mcts2', { knownSlow: [{ id: 'mcts2', maxMs: 1, reason: '' }] })).toThrow(/reason/);
  });
});
