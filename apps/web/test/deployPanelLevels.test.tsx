// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act as reactAct, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { BOT_CHOICES, registerBot, unregisterBot } from '@asl/bots';
import { scenarioById } from '@asl/content';
import { DeployPanel } from '../src/lobby-v2/DeployPanel';
import { LevelSetupContext } from '../src/ai/levelSetup';
import type { LevelSetup } from '../src/ai/levels';
import { COMPUTER_BOT_KEY, COMPUTER_BOT_LEVEL_KEY, DEFAULT_COMPUTER_BOT } from '../src/ai/remoteBots';
import { STUB_BOT_ID, STUB_DEFAULT_SIMS, makeStubSearchBot, stubSearchesIn } from './helpers/stubSearchBot';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.fn(async () => ({ matchId: 'm1' }));
vi.mock('../src/firebase', () => ({ api: (...a: unknown[]) => api(...(a as [])), errorOf: (e: unknown) => (e instanceof Error ? e : new Error(String(e))) }));
vi.mock('../src/auth/AuthProvider', () => ({ useMember: () => ({ status: 'member', profile: { activeMatchId: null } }) }));
vi.mock('../src/profile/usePublicProfile', () => ({ usePublicProfile: () => ({ profile: null, ready: true }) }));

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

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  api.mockClear();
  localStorage.clear();
  registerBot(makeStubSearchBot({ sims: STUB_DEFAULT_SIMS }));
  BOT_CHOICES.push({ id: STUB_BOT_ID, name: 'Stub search bot' });
});
afterEach(() => {
  reactAct(() => root.unmount());
  host.remove();
  unregisterBot(STUB_BOT_ID);
  BOT_CHOICES.splice(BOT_CHOICES.findIndex((b) => b.id === STUB_BOT_ID), 1);
});

const render = (provided?: LevelSetup) =>
  reactAct(async () => {
    const panel = createElement(MemoryRouter, null, createElement(DeployPanel, { scenario }));
    root.render(provided ? createElement(LevelSetupContext.Provider, { value: provided }, panel) : panel);
  });
const strength = () => host.querySelector<HTMLSelectElement>('select[aria-label="Strength"]');
const botSelect = () => host.querySelector<HTMLSelectElement>('select[aria-label="Bot"]')!;
const choose = (el: HTMLSelectElement, value: string) =>
  reactAct(async () => {
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });

describe('the strength selector in the lobby deploy panel [APP-001, APP-002]', () => {
  it('shows the stored level of the stored computer bot, and picking another level remembers it without starting a game', async () => {
    localStorage.setItem(COMPUTER_BOT_KEY, STUB_BOT_ID);
    localStorage.setItem(COMPUTER_BOT_LEVEL_KEY, JSON.stringify({ [STUB_BOT_ID]: 'easy' }));
    await render(setup);
    expect(strength()!.value).toBe('easy');
    await choose(strength()!, 'hard');
    expect(strength()!.value).toBe('hard');
    expect(JSON.parse(localStorage.getItem(COMPUTER_BOT_LEVEL_KEY)!)).toEqual({ [STUB_BOT_ID]: 'hard' });
    expect(api).not.toHaveBeenCalled();
  });

  it('choosing the default level again removes the entry, and the default is never written', async () => {
    localStorage.setItem(COMPUTER_BOT_KEY, STUB_BOT_ID);
    await render(setup);
    expect(strength()!.value).toBe('normal');
    expect(localStorage.getItem(COMPUTER_BOT_LEVEL_KEY)).toBeNull();
    await choose(strength()!, 'hard');
    await choose(strength()!, 'normal');
    expect(localStorage.getItem(COMPUTER_BOT_LEVEL_KEY)).toBeNull();
  });

  it('picking the tabled bot shows its selector, picking another bot takes it away', async () => {
    await render(setup);
    expect(strength()).toBeNull();
    await choose(botSelect(), STUB_BOT_ID);
    expect(localStorage.getItem(COMPUTER_BOT_KEY)).toBe(STUB_BOT_ID);
    expect(strength()).not.toBeNull();
    await choose(botSelect(), 'random');
    expect(strength()).toBeNull();
  });

  it('plays the default opponent, not a withheld bot that was stored as the choice [APP-006]', async () => {
    localStorage.setItem(COMPUTER_BOT_KEY, STUB_BOT_ID);
    await render({ ...setup, withheld: [{ id: STUB_BOT_ID, reason: 'the default level blocks the page for 140 ms' }] });
    expect(botSelect().value).toBe(DEFAULT_COMPUTER_BOT);
    expect(strength()).toBeNull();
    expect([...botSelect().options].map((o) => o.value)).not.toContain(STUB_BOT_ID);
    expect(localStorage.getItem(COMPUTER_BOT_KEY)).toBe(STUB_BOT_ID);
  });

  it('shows no selector and touches no storage in the shipped setup [APP-006]', async () => {
    localStorage.setItem(COMPUTER_BOT_KEY, STUB_BOT_ID);
    const set = vi.spyOn(Storage.prototype, 'setItem');
    await render();
    expect(strength()).toBeNull();
    expect(set).not.toHaveBeenCalled();
    expect(localStorage.getItem(COMPUTER_BOT_LEVEL_KEY)).toBeNull();
    set.mockRestore();
  });
});
