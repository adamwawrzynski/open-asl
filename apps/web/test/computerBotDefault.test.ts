// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { BOTS, findBot, resolveBot } from '@asl/bots';
import { COMPUTER_BOT_KEY, DEFAULT_COMPUTER_BOT, computerBotChoice, readComputerBot, writeComputerBot } from '../src/ai/remoteBots';

afterEach(() => localStorage.clear());

describe('the computer opponent a new match plays by default', () => {
  it('is the tuned Heuristic 2.2 snapshot, a bot the picker offers', () => {
    expect(DEFAULT_COMPUTER_BOT).toBe('heuristic2-t0');
    expect(findBot(DEFAULT_COMPUTER_BOT)).toBe(BOTS['heuristic2-t0']);
  });

  it('is used when the browser has no saved choice', () => {
    expect(readComputerBot()).toBeNull();
    expect(computerBotChoice()).toBe('heuristic2-t0');
  });

  it('gives way to a saved choice, including one that no longer resolves (it falls back as before)', () => {
    writeComputerBot('heuristic');
    expect(computerBotChoice()).toBe('heuristic');
    expect(localStorage.getItem(COMPUTER_BOT_KEY)).toBe('heuristic');
    writeComputerBot('gone-bot');
    expect(computerBotChoice()).toBe('gone-bot');
    expect(resolveBot('gone-bot')).toBe(BOTS['random']);
  });

  it('never writes the default into storage by itself', () => {
    computerBotChoice();
    expect(localStorage.getItem(COMPUTER_BOT_KEY)).toBeNull();
  });
});
