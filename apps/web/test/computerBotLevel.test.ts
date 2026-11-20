// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerBot, unregisterBot } from '@asl/bots';
import { COMPUTER_BOT_LEVEL_KEY, COMPUTER_BOT_KEY, computerBotLevel, readComputerBotLevels, writeComputerBotLevel } from '../src/ai/remoteBots';
import type { LevelTable } from '../src/ai/levels';
import { STUB_BOT_ID, STUB_DEFAULT_SIMS, makeStubSearchBot } from './helpers/stubSearchBot';

const table: LevelTable = [
  { id: 'easy', label: 'Easy', sims: 8, rating: 1400 },
  { id: 'normal', label: 'Normal', sims: 32, rating: 1500, default: true },
  { id: 'hard', label: 'Hard', sims: 128, rating: 1620 },
];

beforeEach(() => registerBot(makeStubSearchBot({ sims: STUB_DEFAULT_SIMS })));
afterEach(() => {
  unregisterBot(STUB_BOT_ID);
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('the remembered level choice [APP-002]', () => {
  it('uses the key asl.computerBotLevel', () => {
    expect(COMPUTER_BOT_LEVEL_KEY).toBe('asl.computerBotLevel');
  });

  it('a choice survives a reload (a fresh read of storage)', () => {
    writeComputerBotLevel(STUB_BOT_ID, 'hard', table);
    expect(JSON.parse(localStorage.getItem(COMPUTER_BOT_LEVEL_KEY)!)).toEqual({ [STUB_BOT_ID]: 'hard' });
    expect(readComputerBotLevels()).toEqual({ [STUB_BOT_ID]: 'hard' });
    expect(computerBotLevel(STUB_BOT_ID, table).id).toBe('hard');
  });

  it('keeps the entries of other bots when one is written', () => {
    localStorage.setItem(COMPUTER_BOT_LEVEL_KEY, JSON.stringify({ other: 'x' }));
    writeComputerBotLevel(STUB_BOT_ID, 'easy', table);
    expect(readComputerBotLevels()).toEqual({ other: 'x', [STUB_BOT_ID]: 'easy' });
  });

  it('an unknown remembered level id falls back to the default level, without an error', () => {
    localStorage.setItem(COMPUTER_BOT_LEVEL_KEY, JSON.stringify({ [STUB_BOT_ID]: 'gone' }));
    expect(computerBotLevel(STUB_BOT_ID, table).id).toBe('normal');
  });

  it('choosing the default again removes the entry (and the key when it was the only one)', () => {
    writeComputerBotLevel(STUB_BOT_ID, 'hard', table);
    writeComputerBotLevel(STUB_BOT_ID, 'normal', table);
    expect(readComputerBotLevels()).toEqual({});
    expect(localStorage.getItem(COMPUTER_BOT_LEVEL_KEY)).toBeNull();
    localStorage.setItem(COMPUTER_BOT_LEVEL_KEY, JSON.stringify({ other: 'x' }));
    writeComputerBotLevel(STUB_BOT_ID, 'hard', table);
    writeComputerBotLevel(STUB_BOT_ID, 'normal', table);
    expect(readComputerBotLevels()).toEqual({ other: 'x' });
  });

  it('never writes the default: reading and building the default level leaves storage untouched', () => {
    const set = vi.spyOn(Storage.prototype, 'setItem');
    expect(computerBotLevel(STUB_BOT_ID, table).id).toBe('normal');
    writeComputerBotLevel(STUB_BOT_ID, 'normal', table);
    expect(set).not.toHaveBeenCalled();
    expect(localStorage.getItem(COMPUTER_BOT_LEVEL_KEY)).toBeNull();
  });

  it('does not touch the bot choice key', () => {
    writeComputerBotLevel(STUB_BOT_ID, 'hard', table);
    expect(localStorage.getItem(COMPUTER_BOT_KEY)).toBeNull();
  });

  it.each(['{not json', '[1,2]', '"x"', 'null', '7'])('corrupt storage (%s) means no remembered choice', (raw) => {
    localStorage.setItem(COMPUTER_BOT_LEVEL_KEY, raw);
    expect(readComputerBotLevels()).toEqual({});
    expect(computerBotLevel(STUB_BOT_ID, table).id).toBe('normal');
  });

  it('ignores entries whose level id is not a string', () => {
    localStorage.setItem(COMPUTER_BOT_LEVEL_KEY, JSON.stringify({ [STUB_BOT_ID]: 5, ok: 'easy' }));
    expect(readComputerBotLevels()).toEqual({ ok: 'easy' });
  });

  it('writing over a corrupt value replaces it', () => {
    localStorage.setItem(COMPUTER_BOT_LEVEL_KEY, '{not json');
    writeComputerBotLevel(STUB_BOT_ID, 'easy', table);
    expect(readComputerBotLevels()).toEqual({ [STUB_BOT_ID]: 'easy' });
  });

  it('unavailable storage: reads mean none, writes fail silently', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(readComputerBotLevels()).toEqual({});
    expect(computerBotLevel(STUB_BOT_ID, table).id).toBe('normal');
    expect(() => writeComputerBotLevel(STUB_BOT_ID, 'hard', table)).not.toThrow();
  });
});
