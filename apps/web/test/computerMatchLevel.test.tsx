// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act as reactAct, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { registerBot, unregisterBot } from '@asl/bots';
import { scenarioById } from '@asl/content';
import type { MatchDoc } from '@asl/platform';
import { ComputerMatch } from '../src/match/MatchRoute';
import { LevelSetupContext } from '../src/ai/levelSetup';
import type { LevelSetup } from '../src/ai/levels';
import { COMPUTER_BOT_KEY, COMPUTER_BOT_LEVEL_KEY, DEFAULT_COMPUTER_BOT } from '../src/ai/remoteBots';
import { STUB_BOT_ID, STUB_DEFAULT_SIMS, makeStubSearchBot, stubSearchesIn } from './helpers/stubSearchBot';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The join in ComputerMatch: the bot and level the player chose in this browser reach `useComputerOpponent`. The
 * persistence (Firestore), the board and the opponent hook itself are replaced; what is under test is what ComputerMatch
 * asks of the hook (the hook honouring `level` is covered in computerHookLevel.test.tsx).
 */
const asked: { seat: { side: string; bot: string } | null; opts: Record<string, unknown> }[] = [];
vi.mock('../src/ai', () => ({
  useComputerOpponent: (_s: unknown, _id: string, _balance: string[], seat: { side: string; bot: string } | null, opts: Record<string, unknown>) => {
    asked.push({ seat, opts });
    return { thinking: false, error: null, stalled: false, caption: null, pings: [], botVersion: null };
  },
}));
vi.mock('../src/match/usePersistedGame', () => ({
  usePersistedGame: () => ({ session: { engine: { currentDecision: () => null }, state: { result: null }, replayError: null }, writeError: null, scored: 'done', lock: null }),
}));
vi.mock('../src/GameScreen', () => ({ GameScreen: () => null }));
vi.mock('../src/firebase', () => ({ api: vi.fn(), db: {}, errorOf: (e: unknown) => (e instanceof Error ? e : new Error(String(e))) }));
vi.mock('../src/auth/AuthProvider', () => ({ useMember: () => ({ user: { uid: 'u1' }, status: 'member', profile: { activeMatchId: null } }) }));

const setup: LevelSetup = {
  tables: {
    [STUB_BOT_ID]: [
      { id: 'easy', label: 'Easy', sims: 8, rating: 1400 },
      { id: 'normal', label: 'Normal', sims: STUB_DEFAULT_SIMS, rating: 1500, default: true },
      { id: 'hard', label: 'Hard', sims: 128, rating: 1620 },
    ],
  },
  deps: { factory: (c) => makeStubSearchBot(c), searchesIn: stubSearchesIn, registeredDefaultSims: STUB_DEFAULT_SIMS },
  withheld: [],
};
const scenario = scenarioById('sk-s7')!;
const match = {
  mode: 'computer',
  status: 'active',
  scenarioId: scenario.id,
  balance: [],
  seats: { [scenario.sides[0]!.side]: { uid: 'u1', displayName: 'Alice' }, [scenario.sides[1]!.side]: { uid: 'computer', displayName: 'Computer' } },
  computer: { side: scenario.sides[1]!.side, bot: 'tactician' },
} as unknown as MatchDoc;

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  asked.length = 0;
  localStorage.clear();
  registerBot(makeStubSearchBot({ sims: STUB_DEFAULT_SIMS }));
});
afterEach(() => {
  reactAct(() => root.unmount());
  host.remove();
  unregisterBot(STUB_BOT_ID);
});

const render = (provided?: LevelSetup) =>
  reactAct(async () => {
    const match_ = createElement(MemoryRouter, null, createElement(ComputerMatch, { matchId: 'm1', match, scenario, actions: [], onReload: () => {} }));
    root.render(provided ? createElement(LevelSetupContext.Provider, { value: provided }, match_) : match_);
  });
const last = () => asked[asked.length - 1]!;

describe('ComputerMatch hands the chosen bot and level to the computer opponent [APP-001, APP-006]', () => {
  it('passes the remembered level and the level setup with the stored bot', async () => {
    localStorage.setItem(COMPUTER_BOT_KEY, STUB_BOT_ID);
    localStorage.setItem(COMPUTER_BOT_LEVEL_KEY, JSON.stringify({ [STUB_BOT_ID]: 'hard' }));
    await render(setup);
    expect(last().seat).toEqual({ side: match.computer!.side, bot: STUB_BOT_ID });
    expect(last().opts['level']).toBe('hard');
    expect(last().opts['levelSetup']).toBe(setup);
  });

  it('passes the default level when none is remembered, and writes nothing', async () => {
    localStorage.setItem(COMPUTER_BOT_KEY, STUB_BOT_ID);
    const set = vi.spyOn(Storage.prototype, 'setItem');
    await render(setup);
    expect(last().opts['level']).toBe('normal');
    expect(set).not.toHaveBeenCalled();
    set.mockRestore();
  });

  it('plays the default opponent, with no level, when the stored bot is withheld', async () => {
    localStorage.setItem(COMPUTER_BOT_KEY, STUB_BOT_ID);
    localStorage.setItem(COMPUTER_BOT_LEVEL_KEY, JSON.stringify({ [STUB_BOT_ID]: 'hard' }));
    await render({ ...setup, withheld: [{ id: STUB_BOT_ID, reason: 'the default level blocks the page for 140 ms' }] });
    expect(last().seat!.bot).toBe(DEFAULT_COMPUTER_BOT);
    expect(last().opts['level']).toBeUndefined();
    expect(localStorage.getItem(COMPUTER_BOT_KEY)).toBe(STUB_BOT_ID);
  });

  it('passes no level for a bot without a table, and with the shipped setup', async () => {
    localStorage.setItem(COMPUTER_BOT_KEY, 'random');
    await render(setup);
    expect(last().seat!.bot).toBe('random');
    expect(last().opts['level']).toBeUndefined();
    localStorage.setItem(COMPUTER_BOT_KEY, STUB_BOT_ID);
    await render();
    expect(last().seat!.bot).toBe(STUB_BOT_ID);
    expect(last().opts['level']).toBeUndefined();
  });
});
