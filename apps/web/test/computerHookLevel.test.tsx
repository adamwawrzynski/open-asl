// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act as reactAct, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { scenarioById } from '@asl/content';
import { BOTS, registerBot, unregisterBot } from '@asl/bots';
import { useLocalGame, type Session } from '../src/game/session';
import { useComputerOpponent } from '../src/ai';
import type { LevelSetup } from '../src/ai/levels';
import { STUB_BOT_ID, STUB_DEFAULT_SIMS, makeStubSearchBot, stubSearchesIn, type StubSearchBot } from './helpers/stubSearchBot';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

let computer: ReturnType<typeof useComputerOpponent> | null = null;
let session: Session | null = null;
let root: Root | null = null;
let registered: StubSearchBot;
type Props = { scenarioId: string; bot: string; level?: string; levelSetup?: LevelSetup };
function Harness({ scenarioId, bot, level, levelSetup }: Props) {
  const scenario = scenarioById(scenarioId)!;
  const played = useLocalGame(scenario, 'level-hook');
  session = played;
  // The seat stays on the side that moves first, so that the bot is started once.
  const [first] = useState(() => played.engine.currentDecision(played.state)!.owner);
  computer = useComputerOpponent(played, scenarioId, [], { side: first, bot }, { speed: 'fast', level, levelSetup });
  return null;
}
const render = (props: Props) => reactAct(() => root!.render(createElement(Harness, props)));
async function wait(ms: number) {
  for (let left = ms; left > 0; left -= 50) await reactAct(() => vi.advanceTimersByTimeAsync(Math.min(50, left)));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  root = createRoot(document.createElement('div'));
  registered = makeStubSearchBot({ sims: STUB_DEFAULT_SIMS });
  registerBot(registered);
});
afterEach(() => {
  reactAct(() => root?.unmount());
  vi.useRealTimers();
  unregisterBot(STUB_BOT_ID);
  computer = null;
  session = null;
});

describe('useComputerOpponent with a level [APP-003]', () => {
  it('records +sims=<n> for a non-default level, and the bot that plays is the one built for it', async () => {
    const built: number[] = [];
    const tracking: LevelSetup = { ...setup, deps: { ...setup.deps!, factory: (c) => (built.push(c.sims), makeStubSearchBot(c)) } };
    render({ scenarioId: 'sk-s7', bot: STUB_BOT_ID, level: 'hard', levelSetup: tracking });
    await wait(300);
    expect(computer!.botVersion).toBe('stub-search@1+sims=128');
    expect(built).toEqual([128]);
    expect(session!.actionCount).toBeGreaterThan(0);
  });

  it('keeps the registry identity at the default level, and does not build another bot', async () => {
    const built: number[] = [];
    const tracking: LevelSetup = { ...setup, deps: { ...setup.deps!, factory: (c) => (built.push(c.sims), makeStubSearchBot(c)) } };
    render({ scenarioId: 'sk-s7', bot: STUB_BOT_ID, level: 'normal', levelSetup: tracking });
    await wait(300);
    expect(computer!.botVersion).toBe('stub-search@1');
    expect(built).toEqual([]);
  });

  it('keeps the registry identity when no level is given', async () => {
    render({ scenarioId: 'sk-s7', bot: STUB_BOT_ID, levelSetup: setup });
    await wait(300);
    expect(computer!.botVersion).toBe('stub-search@1');
  });

  it('keeps the registry identity whatever level is given in a scenario where the bot does not search', async () => {
    render({ scenarioId: 'lma-4', bot: STUB_BOT_ID, level: 'hard', levelSetup: setup });
    await wait(300);
    expect(computer!.botVersion).toBe('stub-search@1');
  });

  it('treats an unknown level id as the default level', async () => {
    render({ scenarioId: 'sk-s7', bot: STUB_BOT_ID, level: 'gone', levelSetup: setup });
    await wait(300);
    expect(computer!.botVersion).toBe('stub-search@1');
  });

  it('ignores a level for a bot without a table, and without level setup (the shipped one) altogether', async () => {
    render({ scenarioId: 'sk-s7', bot: 'random', level: 'hard', levelSetup: setup });
    await wait(300);
    expect(computer!.botVersion).toBe(`random@${BOTS['random']!.version}`);
    render({ scenarioId: 'sk-s7', bot: STUB_BOT_ID, level: 'hard' });
    await wait(300);
    expect(computer!.botVersion).toBe('stub-search@1');
  });
});
