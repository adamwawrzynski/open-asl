import { describe, expect, it } from 'vitest';
import { boundDecision, buildLevelBot, knownSlowFor, levelsFor, withheldFor, SHIPPED_LEVELS, DEFAULT_BOUND_MS } from '../src/ai/levels';
import { MCTS2_LEVELS } from '../src/ai/levelTables';
import { FALLBACK_CELLS, SEARCH_CELLS, fallbackSlices, slicesByLevel } from '../src/ai/levelSlices';
import { WITHHELD_BOTS } from '../src/ai/withheldBots';
import { KNOWN_SLOW_BOTS } from '../src/ai/knownSlowBots';
import { computerBotChoice } from '../src/ai/remoteBots';

/**
 * Task 6.2 of app-search-bots: the main-thread slices of the real `mcts2`, measured once (a Node harness, setImmediate probe)
 * and recorded as data in `levelSlices.ts`; this test applies the bound of APP-005 to the recorded data and pins the decision
 * that the shipped table and withheld list follow from it. Nothing is measured here.
 */
describe('the measured main-thread slices of mcts2 and what they decide [APP-005, APP-006] (task 6.2, amended by task D: offered with a note)', () => {
  it('cover at least four search scenarios, both seats, every tabled level, with at least 10 decisions per cell', () => {
    const scenarios = new Set(SEARCH_CELLS.map((c) => c.scenario));
    expect(scenarios.size).toBeGreaterThanOrEqual(4);
    for (const sc of scenarios) {
      for (const level of MCTS2_LEVELS) {
        const cells = SEARCH_CELLS.filter((c) => c.scenario === sc && c.level === level.id);
        expect(new Set(cells.map((c) => c.seat)).size, `${sc} ${level.id}`).toBe(2);
      }
    }
    for (const c of [...SEARCH_CELLS, ...FALLBACK_CELLS]) expect(c.decisions, `${c.scenario} ${c.level} ${c.seat}`).toBeGreaterThanOrEqual(10);
    for (const c of SEARCH_CELLS) expect(c.searches, `${c.scenario} ${c.level} ${c.seat}`).toBeGreaterThanOrEqual(1);
    expect(new Set(FALLBACK_CELLS.map((c) => c.scenario)).has('lma-2')).toBe(true);
  });

  it('exceed the 100 ms bound at every tabled level (and in fallback decisions), so the bound decision is to withhold the bot', () => {
    const slices = slicesByLevel(SEARCH_CELLS);
    expect(Object.keys(slices).sort()).toEqual(['fast', 'standard', 'thorough']);
    for (const level of MCTS2_LEVELS) expect(Math.max(...slices[level.id]!), level.id).toBeGreaterThan(DEFAULT_BOUND_MS);
    expect(Math.max(...fallbackSlices(FALLBACK_CELLS))).toBeGreaterThan(DEFAULT_BOUND_MS);
    const decision = boundDecision('mcts2', MCTS2_LEVELS, slices, { fallbackSlices: fallbackSlices(FALLBACK_CELLS) });
    expect(decision.kind).toBe('withheld');
    // Without the fallback measurement the default level alone decides the same.
    expect(boundDecision('mcts2', MCTS2_LEVELS, slices).kind).toBe('withheld');
  });

  it('are the reason of the shipped known-slow entry: the owner offers mcts2 despite the overruns, so it is not withheld [APP-006]', () => {
    const entry = knownSlowFor('mcts2', SHIPPED_LEVELS)!;
    expect(entry).toBeDefined();
    expect(KNOWN_SLOW_BOTS).toContainEqual(entry);
    const slices = slicesByLevel(SEARCH_CELLS);
    const maxOf = (level: string): string => String(Math.round(Math.max(...slices[level]!)));
    expect(entry.reason).toContain(`${DEFAULT_BOUND_MS} ms`);
    for (const level of ['fast', 'standard', 'thorough']) expect(entry.reason).toContain(`${level} ${maxOf(level)} ms`);
    expect(entry.reason).toContain(`fallback ${Math.round(Math.max(...fallbackSlices(FALLBACK_CELLS)))} ms`);
    // The measurement still says withheld; the entry is what offers the bot.
    expect(withheldFor('mcts2', SHIPPED_LEVELS)).toBeUndefined();
    expect(WITHHELD_BOTS).toEqual([]);
    expect(levelsFor('mcts2')).toBe(MCTS2_LEVELS);
    expect(buildLevelBot('mcts2', 'fast')).not.toBeNull();
    expect(computerBotChoice()).not.toBe('mcts2');
  });

  it('keep the table as measured data, offered for as long as the bot is not withheld', () => {
    expect(SHIPPED_LEVELS.tables['mcts2']).toBe(MCTS2_LEVELS);
    expect(levelsFor('mcts2', { ...SHIPPED_LEVELS, withheld: [{ id: 'mcts2', reason: 'withheld by the owner' }] })).toBeNull();
  });
});
