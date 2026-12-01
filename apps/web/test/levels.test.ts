import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BOTS, registerBot, unregisterBot } from '@asl/bots';
import {
  SHIPPED_LEVELS,
  boundDecision,
  botIdentity,
  buildLevelBot,
  defaultLevel,
  levelsFor,
  meetsBound,
  validateLevelTable,
  withheldFor,
  withhold,
  type Level,
  type LevelDeps,
  type LevelSetup,
  type LevelTable,
} from '../src/ai/levels';
import { STUB_BOT_ID, STUB_DEFAULT_SIMS, makeStubSearchBot, stubSearchesIn } from './helpers/stubSearchBot';

const deps: LevelDeps = { factory: (c) => makeStubSearchBot(c), searchesIn: stubSearchesIn, registeredDefaultSims: STUB_DEFAULT_SIMS };
const table: LevelTable = [
  { id: 'easy', label: 'Easy', sims: 8, rating: 1400 },
  { id: 'normal', label: 'Normal', sims: 32, rating: 1500, default: true },
  { id: 'hard', label: 'Hard', sims: 128, rating: 1620 },
];
const setup: LevelSetup = { tables: { [STUB_BOT_ID]: table }, deps, withheld: [] };

beforeEach(() => registerBot(makeStubSearchBot({ sims: STUB_DEFAULT_SIMS })));
afterEach(() => unregisterBot(STUB_BOT_ID));

describe('the level table [APP-001]', () => {
  it('has no table in the shipped code for any bot but the delivered search bot: every other bot stays without levels', () => {
    expect(Object.keys(SHIPPED_LEVELS.tables)).toEqual(['mcts2']);
    for (const id of Object.keys(BOTS).filter((b) => b !== 'mcts2')) expect(levelsFor(id)).toBeNull();
  });

  it('is dormant without a table: a setup that has none offers no level and builds none', () => {
    const dormant: LevelSetup = { tables: {}, deps: null, withheld: [] };
    for (const id of Object.keys(BOTS)) {
      expect(levelsFor(id, dormant)).toBeNull();
      expect(buildLevelBot(id, undefined, dormant)).toBeNull();
    }
  });

  it('lists the levels of a tabled, registered bot in increasing sims, and the default is the one flagged', () => {
    const levels = levelsFor(STUB_BOT_ID, setup)!;
    expect(levels.map((l) => l.sims)).toEqual([8, 32, 128]);
    expect(levels.map((l) => [l.label, l.rating])).toEqual([['Easy', 1400], ['Normal', 1500], ['Hard', 1620]]);
    expect(defaultLevel(levels)!.id).toBe('normal');
  });

  it('returns the table as it is: validateLevelTable demands increasing sims, so nothing is sorted behind its back', () => {
    expect(levelsFor(STUB_BOT_ID, setup)).toBe(table);
    const shuffled: readonly Level[] = [table[2]!, table[0]!, table[1]!];
    expect(validateLevelTable(shuffled, deps).join()).toMatch(/strictly increasing/);
  });

  it('gives no selector to a tabled bot that is not in the registry', () => {
    unregisterBot(STUB_BOT_ID);
    expect(levelsFor(STUB_BOT_ID, setup)).toBeNull();
  });

  it('gives no selector to a registered bot without a table', () => {
    expect(levelsFor('random', setup)).toBeNull();
    expect(levelsFor('toString', setup)).toBeNull();
  });

  it('accepts a well-formed table', () => {
    expect(validateLevelTable(table, deps)).toEqual([]);
  });

  it('table without a single default: fails the shape test', () => {
    const none = table.map(({ default: _d, ...l }) => l);
    expect(validateLevelTable(none, deps).join('\n')).toMatch(/exactly one default/);
    const two = table.map((l) => ({ ...l, default: true as const }));
    expect(validateLevelTable(two, deps).join('\n')).toMatch(/exactly one default/);
    const wrong = table.map(({ default: _d, ...l }) => (l.id === 'hard' ? { ...l, default: true as const } : l));
    expect(validateLevelTable(wrong, deps).join('\n')).toMatch(/default level .* registered default/);
    expect(validateLevelTable([], deps).join('\n')).toMatch(/exactly one default|empty/);
  });

  it('rejects sims that are not strictly increasing', () => {
    const dup = [table[0]!, { ...table[1]!, sims: 8 }, table[2]!];
    expect(validateLevelTable(dup, { ...deps, registeredDefaultSims: 8 }).join('\n')).toMatch(/strictly increasing/);
    expect(validateLevelTable([table[1]!, table[0]!, table[2]!], deps).join('\n')).toMatch(/strictly increasing/);
  });

  it('rejects sims the factory refuses', () => {
    for (const sims of [0, 2.5, -4]) {
      const bad = [{ ...table[0]!, sims }, table[1]!, table[2]!];
      expect(validateLevelTable(bad, deps).join('\n')).toMatch(/factory/);
    }
  });

  it('requires a rating, a label and an id on every level', () => {
    const noRating = [{ ...table[0]!, rating: undefined } as unknown as Level, table[1]!, table[2]!];
    expect(validateLevelTable(noRating, deps).join('\n')).toMatch(/rating/);
    const nan = [{ ...table[0]!, rating: Number.NaN }, table[1]!, table[2]!];
    expect(validateLevelTable(nan, deps).join('\n')).toMatch(/rating/);
    const noLabel = [{ ...table[0]!, label: '' }, table[1]!, table[2]!];
    expect(validateLevelTable(noLabel, deps).join('\n')).toMatch(/label/);
    const dupId = [table[0]!, { ...table[1]!, id: 'easy' }, table[2]!];
    expect(validateLevelTable(dupId, deps).join('\n')).toMatch(/unique/);
  });

  it('builds the bot for the chosen level through the factory, and describe() reports its sims', () => {
    const built = buildLevelBot(STUB_BOT_ID, 'hard', setup)!;
    expect(built.level.sims).toBe(128);
    expect(built.runtime.describe().params['sims']).toBe(128);
    expect(built.runtime).not.toBe(BOTS[STUB_BOT_ID]);
  });

  it('builds the default level as the registered bot itself, and an unknown level id as the default', () => {
    expect(buildLevelBot(STUB_BOT_ID, 'normal', setup)!.runtime).toBe(BOTS[STUB_BOT_ID]);
    const unknown = buildLevelBot(STUB_BOT_ID, 'gone', setup)!;
    expect(unknown.level.id).toBe('normal');
    expect(unknown.runtime).toBe(BOTS[STUB_BOT_ID]);
  });

  it('builds nothing for a bot without a table or without injected dependencies', () => {
    expect(buildLevelBot('random', 'easy', setup)).toBeNull();
    expect(buildLevelBot(STUB_BOT_ID, 'easy', { ...setup, deps: null })).toBeNull();
  });
});

describe('the bound on a slice [APP-005]', () => {
  it('meetsBound is true up to and including the bound, false above, default 100 ms', () => {
    expect(meetsBound([])).toBe(true);
    expect(meetsBound([1, 30, 100])).toBe(true);
    expect(meetsBound([30, 100.5])).toBe(false);
    expect(meetsBound([30, 60], 50)).toBe(false);
    expect(meetsBound([30, 50], 50)).toBe(true);
  });

  it('keeps the table when every level meets the bound', () => {
    const d = boundDecision(STUB_BOT_ID, table, { easy: [20], normal: [30, 31], hard: [90] });
    expect(d).toEqual({ kind: 'ok', table });
  });

  it('removes a level whose slices exceed the bound', () => {
    const d = boundDecision(STUB_BOT_ID, table, { easy: [20], normal: [30], hard: [250] });
    expect(d.kind).toBe('trimmed');
    if (d.kind !== 'trimmed') return;
    expect(d.removed).toEqual(['hard']);
    expect(d.table.map((l) => l.id)).toEqual(['easy', 'normal']);
  });

  it('withholds the bot, with a reason, when the default level fails', () => {
    const d = boundDecision(STUB_BOT_ID, table, { easy: [20], normal: [140], hard: [90] });
    expect(d.kind).toBe('withheld');
    if (d.kind !== 'withheld') return;
    expect(d.entry.id).toBe(STUB_BOT_ID);
    expect(d.entry.reason.length).toBeGreaterThan(0);
    expect(d.entry.reason).toMatch(/normal/);
  });

  it('withholds the bot when a fallback decision exceeds the bound', () => {
    const d = boundDecision(STUB_BOT_ID, table, { easy: [20], normal: [30], hard: [90] }, { fallbackSlices: [180] });
    expect(d.kind).toBe('withheld');
    if (d.kind === 'withheld') expect(d.entry.reason).toMatch(/fallback/);
  });

  it('treats a level with no measurement as not meeting the bound', () => {
    expect(boundDecision(STUB_BOT_ID, table, { easy: [20], normal: [30] }).kind).toBe('trimmed');
    expect(boundDecision(STUB_BOT_ID, table, { easy: [20], hard: [30] }).kind).toBe('withheld');
  });
});

describe('the list of withheld bots [APP-006]', () => {
  const withheld: LevelSetup = { ...setup, withheld: [{ id: STUB_BOT_ID, reason: 'the default level blocks the page for 140 ms' }] };

  it('records the reason, available from the list', () => {
    expect(withheldFor(STUB_BOT_ID, withheld)?.reason).toMatch(/140 ms/);
    expect(withheldFor('random', withheld)).toBeUndefined();
    expect(withheldFor(STUB_BOT_ID)).toBeUndefined();
  });

  it('a withheld bot has no levels (the picker leaves it out; no selector)', () => {
    expect(levelsFor(STUB_BOT_ID, withheld)).toBeNull();
    expect(buildLevelBot(STUB_BOT_ID, 'easy', withheld)).toBeNull();
  });

  it('rejects a hand-written entry with a blank reason instead of quietly offering the bot', () => {
    for (const reason of ['', '   ']) {
      const blank: LevelSetup = { ...setup, withheld: [{ id: STUB_BOT_ID, reason }] };
      expect(() => withheldFor(STUB_BOT_ID, blank)).toThrow(/reason/);
      expect(() => levelsFor(STUB_BOT_ID, blank)).toThrow(/reason/);
    }
    // An entry for another bot is not looked at.
    expect(withheldFor('random', { withheld: [{ id: STUB_BOT_ID, reason: '' }] })).toBeUndefined();
  });

  it('refuses an entry without a reason', () => {
    expect(() => withhold(STUB_BOT_ID, '')).toThrow(/reason/);
    expect(() => withhold(STUB_BOT_ID, '   ')).toThrow(/reason/);
    expect(withhold(STUB_BOT_ID, 'too slow')).toEqual({ id: STUB_BOT_ID, reason: 'too slow' });
  });
});

describe('the bot identity with level [APP-003]', () => {
  const registered = () => BOTS[STUB_BOT_ID]!;

  it('differs by the simulation count between two non-default levels, and is otherwise equal', () => {
    const at8 = buildLevelBot(STUB_BOT_ID, 'easy', setup)!;
    const at128 = buildLevelBot(STUB_BOT_ID, 'hard', setup)!;
    const a = botIdentity(at8.runtime, at8.level);
    const b = botIdentity(at128.runtime, at128.level);
    expect(a).toBe('stub-search@1+sims=8');
    expect(b).toBe('stub-search@1+sims=128');
    expect(a.replace('+sims=8', '')).toBe(b.replace('+sims=128', ''));
  });

  it('keeps the registry identity at the default level and without a level', () => {
    expect(botIdentity(registered())).toBe('stub-search@1');
    expect(botIdentity(registered(), table[1])).toBe('stub-search@1');
    const def = buildLevelBot(STUB_BOT_ID, 'normal', setup)!;
    expect(botIdentity(def.runtime, def.level)).toBe('stub-search@1');
  });

  it('is the registry identity for a bot that has no levels', () => {
    expect(botIdentity(BOTS['random']!)).toBe(`random@${BOTS['random']!.version}`);
  });

  it('is the registry identity whatever level is stored where the bot does not search', () => {
    const lma = buildLevelBot(STUB_BOT_ID, 'hard', setup, 'lma-4')!;
    expect(lma.runtime).toBe(registered());
    expect(botIdentity(lma.runtime, lma.searching ? lma.level : undefined)).toBe('stub-search@1');
    expect(lma.searching).toBe(false);
    expect(buildLevelBot(STUB_BOT_ID, 'hard', setup, 'sk-s7')!.searching).toBe(true);
  });
});
