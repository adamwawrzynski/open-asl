// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act as reactAct, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BOT_CHOICES, registerBot, unregisterBot, type BotRuntime } from '@asl/bots';
import { scenarioById } from '@asl/content';
import { ModelPicker } from '../src/match/ModelPicker';
import { LevelSetupContext } from '../src/ai/levelSetup';
import { SHIPPED_LEVELS, type LevelSetup } from '../src/ai/levels';
import { forgetRemoteBots } from '../src/ai/remoteBots';
import { STUB_BOT_ID, STUB_DEFAULT_SIMS, makeStubSearchBot, stubSearchesIn } from './helpers/stubSearchBot';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOTE = 'Plays as Heuristic 2 in this scenario';
/** The scenario where the stub searches, where it plays as Heuristic 2, and one it does not support at all. */
const SEARCH = 'sk-s7';
const FALLBACK = 'lma-4';
const UNSUPPORTED = 'lma-5';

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

let host: HTMLElement;
let root: Root;
let picked: string[];
let levelsPicked: string[];
let choiceAdded = false;

function Harness({ initial, scenarioId, side, levelId, provide }: { initial: string; scenarioId?: string; side?: string; levelId?: string; provide?: LevelSetup }) {
  const [value, setValue] = useState(initial);
  const picker = createElement(ModelPicker, {
    value,
    onChange: (id: string) => (picked.push(id), setValue(id)),
    scenarioId,
    side,
    levelId,
    onLevelChange: (id: string) => levelsPicked.push(id),
  });
  return provide ? createElement(LevelSetupContext.Provider, { value: provide }, picker) : picker;
}

/** A stub that supports every scenario but `UNSUPPORTED`. */
function registerStub() {
  const stub = makeStubSearchBot({ sims: STUB_DEFAULT_SIMS });
  const bot: BotRuntime = { ...stub, supports: (sc) => sc.id !== UNSUPPORTED };
  registerBot(bot);
  // `BOT_CHOICES` is the list of built-in bots taken when the registry module loads: the stub joins it for the test.
  BOT_CHOICES.push({ id: bot.id, name: bot.name });
  choiceAdded = true;
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  picked = [];
  levelsPicked = [];
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => {
  reactAct(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  unregisterBot(STUB_BOT_ID);
  if (choiceAdded) BOT_CHOICES.splice(BOT_CHOICES.findIndex((b) => b.id === STUB_BOT_ID), 1);
  choiceAdded = false;
  forgetRemoteBots();
});

const render = (props: Parameters<typeof Harness>[0]) => reactAct(async () => root.render(createElement(Harness, props)));
const sideOf = (scenarioId: string) => scenarioById(scenarioId)!.sides[0]!.side;
const strength = () => host.querySelector<HTMLSelectElement>('select[aria-label="Strength"]');
const botSelect = () => host.querySelector<HTMLSelectElement>('select[aria-label="Bot"]')!;
const builtIn = () => [...botSelect().querySelectorAll('optgroup[label="Built in"] option')].map((o) => (o as HTMLOptionElement).value);
const hasNote = () => host.textContent?.includes(NOTE) ?? false;
const SLOW_NOTE = 'This bot searches ahead: the page can freeze for a few seconds on a move.';
const hasSlowNote = () => host.textContent?.includes(SLOW_NOTE) ?? false;

describe('the strength selector [APP-001]', () => {
  it('lists the levels of a tabled, registered bot in increasing sims as "label (rating)", the default level selected', async () => {
    registerStub();
    await render({ initial: STUB_BOT_ID, scenarioId: SEARCH, side: sideOf(SEARCH), provide: setup });
    const select = strength()!;
    expect(select).not.toBeNull();
    expect([...select.options].map((o) => o.textContent)).toEqual(['Easy (1400)', 'Normal (1500)', 'Hard (1620)']);
    expect([...select.options].map((o) => o.value)).toEqual(['easy', 'normal', 'hard']);
    expect(select.value).toBe('normal');
    expect(hasNote()).toBe(false);
  });

  it('shows the remembered level, and an id that is not in the table as the default level', async () => {
    registerStub();
    await render({ initial: STUB_BOT_ID, scenarioId: SEARCH, side: sideOf(SEARCH), levelId: 'hard', provide: setup });
    expect(strength()!.value).toBe('hard');
    await render({ initial: STUB_BOT_ID, scenarioId: SEARCH, side: sideOf(SEARCH), levelId: 'gone', provide: setup });
    expect(strength()!.value).toBe('normal');
  });

  it('reports the level the player picks', async () => {
    registerStub();
    await render({ initial: STUB_BOT_ID, scenarioId: SEARCH, side: sideOf(SEARCH), provide: setup });
    await reactAct(async () => {
      strength()!.value = 'hard';
      strength()!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(levelsPicked).toEqual(['hard']);
    expect(picked).toEqual([]);
  });

  it('is hidden for a bot without a table, for a tabled bot that is not registered, and without a scenario it can read', async () => {
    registerStub();
    await render({ initial: 'random', scenarioId: SEARCH, side: sideOf(SEARCH), provide: setup });
    expect(strength()).toBeNull();
    expect(hasNote()).toBe(false);
    unregisterBot(STUB_BOT_ID);
    await render({ initial: STUB_BOT_ID, scenarioId: SEARCH, side: sideOf(SEARCH), provide: setup });
    expect(strength()).toBeNull();
    expect(hasNote()).toBe(false);
  });

  it('follows the bot choice: appears when the tabled bot is picked and goes when another is', async () => {
    registerStub();
    await render({ initial: 'random', scenarioId: SEARCH, side: sideOf(SEARCH), provide: setup });
    expect(strength()).toBeNull();
    await reactAct(async () => {
      botSelect().value = STUB_BOT_ID;
      botSelect().dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(picked).toEqual([STUB_BOT_ID]);
    expect(strength()).not.toBeNull();
    await reactAct(async () => {
      botSelect().value = 'pass';
      botSelect().dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(strength()).toBeNull();
  });
});

describe('the note where the bot plays as Heuristic 2 [APP-004]', () => {
  it('shows the note and hides the selector in a scenario where the bot does not search', async () => {
    registerStub();
    await render({ initial: STUB_BOT_ID, scenarioId: FALLBACK, side: sideOf(FALLBACK), provide: setup });
    expect(hasNote()).toBe(true);
    expect(strength()).toBeNull();
  });

  it('shows no note and the selector in a scenario where the bot searches', async () => {
    registerStub();
    await render({ initial: STUB_BOT_ID, scenarioId: SEARCH, side: sideOf(SEARCH), provide: setup });
    expect(hasNote()).toBe(false);
    expect(strength()).not.toBeNull();
  });

  it('greys the bot out and shows no note and no selector in a scenario it does not support', async () => {
    registerStub();
    await render({ initial: 'random', scenarioId: UNSUPPORTED, side: sideOf(UNSUPPORTED), provide: setup });
    const option = [...botSelect().options].find((o) => o.value === STUB_BOT_ID)!;
    expect(option.disabled).toBe(true);
    expect(option.textContent).toContain('not for this scenario');
    await render({ initial: STUB_BOT_ID, scenarioId: UNSUPPORTED, side: sideOf(UNSUPPORTED), provide: setup });
    expect(hasNote()).toBe(false);
    expect(strength()).toBeNull();
  });

  it('asks the predicate of the setup, with no scenario list of its own', async () => {
    registerStub();
    const asked: string[] = [];
    const spying: LevelSetup = { ...setup, deps: { ...setup.deps!, searchesIn: (s) => (asked.push(s), s === 'lma-6') } };
    await render({ initial: STUB_BOT_ID, scenarioId: 'lma-6', side: sideOf('lma-6'), provide: spying });
    expect(asked).toContain('lma-6');
    expect(hasNote()).toBe(false);
    expect(strength()).not.toBeNull();
    await render({ initial: STUB_BOT_ID, scenarioId: SEARCH, side: sideOf(SEARCH), provide: spying });
    expect(hasNote()).toBe(true);
  });
});

describe('withheld bots and dormancy [APP-006]', () => {
  it('does not list a withheld bot in the Built in group, and shows no selector for it', async () => {
    registerStub();
    await render({ initial: 'random', scenarioId: SEARCH, side: sideOf(SEARCH), provide: setup });
    expect(builtIn()).toContain(STUB_BOT_ID);
    const withheld: LevelSetup = { ...setup, withheld: [{ id: STUB_BOT_ID, reason: 'the default level blocks the page for 140 ms' }] };
    await render({ initial: 'random', scenarioId: SEARCH, side: sideOf(SEARCH), provide: withheld });
    expect(builtIn()).not.toContain(STUB_BOT_ID);
    expect(builtIn()).toContain('random');
    expect(strength()).toBeNull();
  });

  it('renders exactly as before without a tabled bot: nothing injected, a table for a bot that is not registered, a withheld bot that is not registered', async () => {
    await render({ initial: 'random', scenarioId: SEARCH, side: sideOf(SEARCH) });
    const before = host.innerHTML;
    expect(host.querySelectorAll('select')).toHaveLength(1);
    expect(strength()).toBeNull();
    expect(hasNote()).toBe(false);
    // The shipped setup offers `mcts2` (known slow, task D): every built-in bot is listed.
    expect(builtIn()).toEqual(BOT_CHOICES.map((b) => b.id));
    // A fixed baseline, not only the picker compared with itself: the built-in bots as they are today, no greyed option,
    // and the picker's parts in their old order (bot select, then the two "add" rows).
    expect(builtIn()).toEqual(['random', 'pass', 'heuristic', 'heuristic2', 'heuristic2-t0', 'heuristic2-d1', 'heuristic2-d2', 'heuristic2-f1', 'mcts2', 'heuristic2-v20']);
    expect([...botSelect().options].some((o) => o.disabled)).toBe(false);
    expect(botSelect().querySelectorAll('optgroup')).toHaveLength(1);
    expect([...host.querySelector('.model-picker')!.children].map((c) => `${c.tagName}.${c.className}`)).toEqual(['SELECT.', 'DIV.model-picker-add', 'DIV.model-picker-add']);
    // (the injected setups keep the shipped withheld list, which is empty: the real `mcts2` is registered and offered in the app)
    await render({ initial: 'random', scenarioId: SEARCH, side: sideOf(SEARCH), provide: { ...setup, withheld: SHIPPED_LEVELS.withheld } });
    expect(host.innerHTML).toBe(before);
    await render({ initial: 'random', scenarioId: SEARCH, side: sideOf(SEARCH), provide: { ...setup, withheld: [...SHIPPED_LEVELS.withheld, { id: STUB_BOT_ID, reason: 'too slow' }] } });
    expect(host.innerHTML).toBe(before);
    // The tabled bot itself, chosen while it is not registered, gets no selector and no note either.
    await render({ initial: STUB_BOT_ID, scenarioId: FALLBACK, side: sideOf(FALLBACK), provide: setup });
    expect(strength()).toBeNull();
    expect(hasNote()).toBe(false);
  });

  it('writes no storage key while rendering the selector', async () => {
    registerStub();
    const set = vi.spyOn(Storage.prototype, 'setItem');
    await render({ initial: STUB_BOT_ID, scenarioId: SEARCH, side: sideOf(SEARCH), provide: setup });
    expect(set).not.toHaveBeenCalled();
    set.mockRestore();
  });
});

describe('known-slow bots: offered with a note [APP-006, owner decision 2026-11-26]', () => {
  it('lists the real mcts2 with its Strength selector (default level standard) and the note, and writes no storage key', async () => {
    const set = vi.spyOn(Storage.prototype, 'setItem');
    await render({ initial: 'mcts2', scenarioId: SEARCH, side: sideOf(SEARCH) });
    expect(builtIn()).toContain('mcts2');
    const select = strength()!;
    expect(select).not.toBeNull();
    expect([...select.options].map((o) => o.value)).toEqual(['fast', 'standard', 'thorough']);
    expect([...select.options].map((o) => o.textContent)).toEqual(['Fast (8 simulations) (1970)', 'Standard (16 simulations) (1947)', 'Thorough (32 simulations) (1981)']);
    expect(select.value).toBe('standard');
    expect(hasSlowNote()).toBe(true);
    expect(set).not.toHaveBeenCalled();
    set.mockRestore();
  });

  it('shows the note only while a known-slow bot is chosen, and reports a level the player picks', async () => {
    await render({ initial: 'heuristic2', scenarioId: SEARCH, side: sideOf(SEARCH) });
    expect(hasSlowNote()).toBe(false);
    await reactAct(async () => {
      botSelect().value = 'mcts2';
      botSelect().dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(picked).toEqual(['mcts2']);
    expect(hasSlowNote()).toBe(true);
    await reactAct(async () => {
      strength()!.value = 'thorough';
      strength()!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(levelsPicked).toEqual(['thorough']);
    await reactAct(async () => {
      botSelect().value = 'pass';
      botSelect().dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(hasSlowNote()).toBe(false);
  });

  it('shows the note beside the Heuristic 2 note in a fallback scenario (plain Heuristic 2 decisions overran the bound too)', async () => {
    await render({ initial: 'mcts2', scenarioId: FALLBACK, side: sideOf(FALLBACK) });
    expect(hasNote()).toBe(true);
    expect(hasSlowNote()).toBe(true);
    expect(strength()).toBeNull();
  });

  it('is driven by the setup: an injected known-slow entry gets the note, a bot not on the list gets none (above), a withheld bot gets neither listing nor note', async () => {
    registerStub();
    await render({ initial: STUB_BOT_ID, scenarioId: SEARCH, side: sideOf(SEARCH), provide: setup });
    expect(hasSlowNote()).toBe(false);
    const slow: LevelSetup = { ...setup, knownSlow: [{ id: STUB_BOT_ID, maxMs: 140, reason: 'blocks the page for 140 ms' }] };
    await render({ initial: STUB_BOT_ID, scenarioId: SEARCH, side: sideOf(SEARCH), provide: slow });
    expect(hasSlowNote()).toBe(true);
    expect(strength()).not.toBeNull();
    const both: LevelSetup = { ...slow, withheld: [{ id: STUB_BOT_ID, reason: 'withheld by the owner' }] };
    await render({ initial: STUB_BOT_ID, scenarioId: SEARCH, side: sideOf(SEARCH), provide: both });
    expect(builtIn()).not.toContain(STUB_BOT_ID);
    expect(hasSlowNote()).toBe(false);
    expect(strength()).toBeNull();
  });
});
