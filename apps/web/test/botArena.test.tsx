// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act as reactAct, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { scenarioById } from '@asl/content';
import { ARENA_SCENARIOS, arenaFromParams, arenaPath, arenaSetupPath, readArenaBots, ARENA_BOTS_KEY } from '../src/match/arenaSetup';
import { BotArena } from '../src/match/BotArena';
import { useLocalGame, type Session } from '../src/game/session';
import { useComputerOpponent } from '../src/ai';

// The real board needs the whole game screen; the picker tests only care where Start leads.
vi.mock('../src/GameScreen', () => ({ GameScreen: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('the bot arena address', () => {
  it('names a Starter Kit scenario, a seed and a bot for each side', () => {
    const setup = arenaFromParams(new URLSearchParams('scenario=sk-s7&seed=abc&a=random&b=random'))!;
    expect(setup.scenario.id).toBe('sk-s7');
    expect(setup.seed).toBe('abc');
    expect(arenaFromParams(new URL(`http://x${arenaPath(setup)}`).searchParams)?.seed).toBe('abc');
  });

  it('falls back to the picker for an unknown scenario, and to the random bot for an unknown bot', () => {
    expect(arenaFromParams(new URLSearchParams('scenario=nope'))).toBeNull();
    expect(arenaFromParams(new URLSearchParams(''))).toBeNull();
    expect(arenaFromParams(new URLSearchParams('scenario=sk-s7&a=ghost'))!.bots).toEqual(['random', 'random']);
    expect(arenaFromParams(new URLSearchParams('scenario=sk-s7&a=pass&b=random'))!.bots).toEqual(['pass', 'random']);
    // A remote bot is restored from the saved addresses when the match starts: its id is kept so a missing one shows an error.
    expect(arenaFromParams(new URLSearchParams('scenario=sk-s7&a=remote:rl1&b=remote:'))!.bots).toEqual(['remote:rl1', 'remote:']);
    // Object.prototype members are not bots.
    expect(arenaFromParams(new URLSearchParams('scenario=sk-s7&a=toString'))!.bots).toEqual(['random', 'random']);
  });
});

describe('the arena setup address', () => {
  it('a scenario-only address does not describe a game, so the picker is shown', () => {
    expect(arenaFromParams(new URLSearchParams('scenario=sk-s7'))).toBeNull();
    expect(arenaFromParams(new URLSearchParams('scenario=sk-s7&seed='))).toBeNull();
  });

  it('arenaSetupPath names the scenario and nothing else', () => {
    const sc = ARENA_SCENARIOS[1] ?? ARENA_SCENARIOS[0]!;
    const url = new URL(`http://x${arenaSetupPath(sc)}`);
    expect(url.pathname).toBe('/app/bots');
    expect([...url.searchParams.entries()]).toEqual([['scenario', sc.id]]);
    expect(arenaFromParams(url.searchParams)).toBeNull();
  });
});

describe('the last chosen bots', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('default to random against random', () => {
    localStorage.clear();
    expect(readArenaBots()).toEqual(['random', 'random']);
  });

  it('are restored when both are known, a remote one that is not connected yet included', () => {
    localStorage.setItem(ARENA_BOTS_KEY, JSON.stringify(['pass', 'remote:rl1']));
    expect(readArenaBots()).toEqual(['pass', 'remote:rl1']);
  });

  it('fall back to the default per seat for an unknown id, and altogether for corrupt storage', () => {
    localStorage.setItem(ARENA_BOTS_KEY, JSON.stringify(['ghost', 'pass']));
    expect(readArenaBots()).toEqual(['random', 'pass']);
    localStorage.setItem(ARENA_BOTS_KEY, JSON.stringify(['toString', 7]));
    expect(readArenaBots()).toEqual(['random', 'random']);
    for (const bad of ['{not json', '"pass"', '{"a":1}', 'null', '[]']) {
      localStorage.setItem(ARENA_BOTS_KEY, bad);
      expect(readArenaBots()).toEqual(['random', 'random']);
    }
  });

  it('do not crash when storage throws', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } });
    expect(readArenaBots()).toEqual(['random', 'random']);
  });
});

describe('the arena picker', () => {
  let host: HTMLElement;
  let pickerRoot: Root;
  let here = '';
  function Where() {
    const l = useLocation();
    here = l.pathname + l.search;
    return null;
  }
  beforeEach(() => {
    localStorage.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    pickerRoot = createRoot(host);
  });
  afterEach(() => {
    reactAct(() => pickerRoot.unmount());
    host.remove();
    localStorage.clear();
  });
  const show = (url: string) =>
    reactAct(() => pickerRoot.render(createElement(MemoryRouter, { initialEntries: [url] }, createElement(BotArena), createElement(Where))));
  const scenarioSelect = () => host.querySelector<HTMLSelectElement>('label select')!;
  const botSelects = () => [...host.querySelectorAll<HTMLSelectElement>('select[aria-label="Bot"]')];
  const choose = (el: HTMLSelectElement, value: string) =>
    reactAct(async () => {
      el.value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
  const click = (text: string) =>
    reactAct(async () => void [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!.dispatchEvent(new MouseEvent('click', { bubbles: true })));

  it('preselects the scenario named by ?scenario= and does not start a game', async () => {
    const other = ARENA_SCENARIOS[ARENA_SCENARIOS.length - 1]!;
    expect(other.id).not.toBe(ARENA_SCENARIOS[0]!.id);
    await show(`/app/bots?scenario=${other.id}`);
    expect(scenarioSelect().value).toBe(other.id);
    expect(host.textContent).toContain('Watch the computers play');
    expect(botSelects()).toHaveLength(2);
  });

  it('ignores an unknown scenario id and starts with the first one', async () => {
    await show('/app/bots?scenario=nope');
    expect(scenarioSelect().value).toBe(ARENA_SCENARIOS[0]!.id);
  });

  it('starts with the first scenario when nothing is asked for', async () => {
    await show('/app/bots');
    expect(scenarioSelect().value).toBe(ARENA_SCENARIOS[0]!.id);
    expect(botSelects().map((s) => s.value)).toEqual(['random', 'random']);
  });

  it('restores the last chosen bots and remembers the new ones on Start', async () => {
    localStorage.setItem(ARENA_BOTS_KEY, JSON.stringify(['pass', 'remote:gone']));
    await show('/app/bots?scenario=sk-s7');
    expect(botSelects().map((s) => s.value)).toEqual(['pass', 'remote:gone']);
    expect(host.textContent).toContain('remote:gone (not connected)');
    await choose(botSelects()[1]!, 'random');
    await click('Start watching');
    expect(JSON.parse(localStorage.getItem(ARENA_BOTS_KEY)!)).toEqual(['pass', 'random']);
    expect(here).toMatch(/^\/app\/bots\?.*scenario=sk-s7.*a=pass.*b=random/);
  });

  it('still starts when storage throws', async () => {
    const real = Storage.prototype.setItem;
    Storage.prototype.setItem = () => { throw new Error('denied'); };
    try {
      await show('/app/bots?scenario=sk-s7');
      await click('Start watching');
      expect(here).toMatch(/a=random&b=random/);
    } finally {
      Storage.prototype.setItem = real;
    }
  });
});

const scenario = scenarioById('sk-s7')!;
let session: Session | null = null;
function Both({ paused }: { paused: boolean }) {
  const s = useLocalGame(scenario, 'arena-test');
  session = s;
  const [a, b] = scenario.sides.map((x) => x.side) as [string, string];
  useComputerOpponent(s, scenario.id, [], { side: a, bot: 'random' }, { speed: 'fast', paused });
  useComputerOpponent(s, scenario.id, [], { side: b, bot: 'random' }, { speed: 'fast', paused });
  return null;
}

let root: Root | null = null;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  reactAct(() => root?.unmount());
  vi.useRealTimers();
  session = null;
});

/** Inside one `act` React renders only once, so a move per step: advance the clock in small steps, each its own act. */
async function ticks(n: number, until?: () => boolean) {
  for (let i = 0; i < n && !until?.(); i++) await reactAct(() => vi.advanceTimersByTimeAsync(70));
}

describe('two computers on one game', () => {
  it('Pause holds them both', async () => {
    reactAct(() => root!.render(createElement(Both, { paused: true })));
    await ticks(40);
    expect(session!.actionCount).toBe(0);
    reactAct(() => root!.render(createElement(Both, { paused: false })));
    await ticks(40);
    expect(session!.actionCount).toBeGreaterThan(10);
  });

  it('play both sides in turn until the game is over', async () => {
    reactAct(() => root!.render(createElement(Both, { paused: false })));
    await ticks(3_000, () => !!session!.state.result);
    expect(session!.state.result).not.toBeNull();
    const owners = new Set<string>();
    for (const e of session!.log) if (e.type === 'decision.pushed') owners.add((e.payload as { decision: { owner: string } }).decision.owner);
    // Decisions of both sides were answered: the game kept going past each hand-over.
    expect(owners.size).toBe(2);
  }, 60_000);
});

describe('the arena report', () => {
  it('is built from the seed and the bots’ actions, with a series per player turn and no replay of its own', async () => {
    const { newGame } = await import('@asl/content');
    const { decide, resolveBot } = await import('@asl/bots');
    const { buildArenaReport } = await import('../src/match/arenaReport');
    const setup = arenaFromParams(new URLSearchParams('scenario=sk-s7&seed=report-test&a=random&b=random'))!;
    const { engine, state: s0 } = newGame(setup.scenario, setup.seed);
    const actions = [];
    const sessions = Object.fromEntries(await Promise.all(setup.scenario.sides.map(async (x) => [x.side, await resolveBot('random').start({ scenario: setup.scenario, side: x.side, engine, seed: setup.seed })] as const)));
    let state = s0;
    for (let i = 0; !state.result && i < 4000; i++) {
      const owner = engine.currentDecision(state)!.owner;
      const action = (await decide(engine, state, owner, sessions[owner]!, { rand: mulberry(i + 1) }))!;
      actions.push(action);
      state = engine.submit(state, action).state;
    }
    expect(state.result).not.toBeNull();
    const report = await buildArenaReport(setup, actions, state.result!);
    expect(report.scenario.id).toBe('sk-s7');
    expect(report.result.winner).toBe(state.result!.winner);
    expect(report.sides.every((s) => s.player.computer)).toBe(true);
    // Strength is the series per player turn that every scenario gets: a label per player turn and one count per side.
    expect(report.strength.labels.length).toBeGreaterThan(2);
    for (const side of setup.scenario.sides) expect(report.strength.sides[side.side]).toHaveLength(report.strength.labels.length);
  }, 60_000);
});

function mulberry(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
