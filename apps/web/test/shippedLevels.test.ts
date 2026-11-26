import { describe, expect, it } from 'vitest';
import { findBot, makeMcts2Bot, searchesIn } from '@asl/bots';
import { SHIPPED_LEVELS, buildLevelBot, botIdentity, defaultLevel, levelsFor, validateLevelTable } from '../src/ai/levels';

/** The real table of `mcts2` and the real factory (no stubs): task 6.1 of app-search-bots [APP-001]. */
const registered = findBot('mcts2')!;
/** The table and its wiring as if the bot were not withheld: the withheld list (task 6.2, `levelBound.test.ts`) switches the whole bot off. */
const OFFERED = { ...SHIPPED_LEVELS, withheld: [] };
const registeredSims = registered.describe().params['sims'] as number;

describe('the shipped level table of mcts2 [APP-001]', () => {
  it('has the three rated budgets in increasing sims, labelled by thinking budget, with the ratings of the leaderboard report', () => {
    const table = SHIPPED_LEVELS.tables['mcts2']!;
    expect(table.map((l) => [l.id, l.label, l.sims, l.rating])).toEqual([
      ['fast', 'Fast (8 simulations)', 8, 1970],
      ['standard', 'Standard (16 simulations)', 16, 1947],
      ['thorough', 'Thorough (32 simulations)', 32, 1981],
    ]);
  });

  it('has exactly one default level, the one whose sims equal the registered bot', () => {
    const table = SHIPPED_LEVELS.tables['mcts2']!;
    expect(table.filter((l) => l.default === true)).toHaveLength(1);
    expect(defaultLevel(table)!.sims).toBe(registeredSims);
    expect(registeredSims).toBe(16);
    expect(SHIPPED_LEVELS.deps!.registeredDefaultSims).toBe(registeredSims);
  });

  it('is well formed under the real factory', () => {
    expect(validateLevelTable(SHIPPED_LEVELS.tables['mcts2']!, { factory: makeMcts2Bot, registeredDefaultSims: registeredSims })).toEqual([]);
    expect(validateLevelTable(SHIPPED_LEVELS.tables['mcts2']!, SHIPPED_LEVELS.deps!)).toEqual([]);
  });

  it('wires the real predicate of @asl/bots', () => {
    expect(SHIPPED_LEVELS.deps!.searchesIn).toBe(searchesIn);
    expect(SHIPPED_LEVELS.deps!.searchesIn('sk-s7')).toBe(true);
    expect(SHIPPED_LEVELS.deps!.searchesIn('lma-4')).toBe(false);
  });

  it('is offered for the registered mcts2 and for no other bot', () => {
    expect(levelsFor('mcts2', OFFERED)).toBe(SHIPPED_LEVELS.tables['mcts2']);
    expect(Object.keys(SHIPPED_LEVELS.tables)).toEqual(['mcts2']);
    expect(levelsFor('heuristic2', OFFERED)).toBeNull();
  });

  it('builds the bot of every level; the default level is the registered bot itself', () => {
    for (const id of ['fast', 'standard', 'thorough']) {
      const built = buildLevelBot('mcts2', id, OFFERED, 'sk-s7')!;
      expect(built.level.id).toBe(id);
      expect(built.runtime.describe().params['sims']).toBe(built.level.sims);
    }
    expect(buildLevelBot('mcts2', 'standard', OFFERED, 'sk-s7')!.runtime).toBe(registered);
    expect(buildLevelBot('mcts2', undefined, OFFERED, 'sk-s7')!.runtime).toBe(registered);
    expect(buildLevelBot('mcts2', 'fast', OFFERED, 'sk-s7')!.runtime).not.toBe(registered);
  });

  it('identifies a non-default level by its simulation count and the default by the registry identity [APP-003]', () => {
    const fast = buildLevelBot('mcts2', 'fast', OFFERED, 'sk-s7')!;
    const standard = buildLevelBot('mcts2', 'standard', OFFERED, 'sk-s7')!;
    expect(botIdentity(fast.runtime, fast.level)).toBe(`mcts2@${registered.version}+sims=8`);
    expect(botIdentity(standard.runtime, standard.level)).toBe(`mcts2@${registered.version}`);
  });
});
