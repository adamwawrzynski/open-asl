// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act as reactAct, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { scenarioById } from '@asl/content';
import { BOTS, registerBot, unregisterBot, type BotRuntime } from '@asl/bots';
import { useLocalGame, type Session } from '../src/game/session';
import { useComputerOpponent, type ComputerSeat, type ComputerSpeed } from '../src/ai';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const scenario = scenarioById('sk-s7')!;

let session: Session | null = null;
let computer: ReturnType<typeof useComputerOpponent> | null = null;
/** Every call of `act`, refused or not (the engine would refuse a stale answer, so `actionCount` alone cannot tell). */
let actCalls = 0;
function Harness({ seat, paused, speed, moved }: { seat: ComputerSeat | null; paused?: boolean; speed?: ComputerSpeed; moved?: (ms: number) => void }) {
  const played = useLocalGame(scenario, 'hook-test');
  const s: Session = { ...played, act: (a) => (actCalls++, played.act(a)) };
  session = s;
  computer = useComputerOpponent(s, scenario.id, [], seat, { paused, speed, onMove: moved });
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
  computer = null;
  actCalls = 0;
});

const render = (props: Parameters<typeof Harness>[0]) => reactAct(() => root!.render(createElement(Harness, props)));
/** Inside one `act` React renders only once, so the clock moves in small steps, each its own act. */
async function wait(ms: number) {
  for (let left = ms; left > 0; left -= 50) await reactAct(() => vi.advanceTimersByTimeAsync(Math.min(50, left)));
}

describe('useComputerOpponent', () => {
  it('plays its own side and stops when the decision is the human’s', async () => {
    render({ seat: null });
    const first = session!.engine.currentDecision(session!.state)!.owner;
    const human = scenario.sides.find((s) => s.side !== first)!.side;
    const moves: number[] = [];
    render({ seat: { side: first, bot: 'random' }, speed: 'fast', moved: (ms) => moves.push(ms) });
    expect(computer!.thinking).toBe(true);
    await wait(5_000);
    expect(session!.actionCount).toBeGreaterThan(0);
    expect(moves.length).toBe(session!.actionCount);
    expect(computer!.caption).not.toBeNull();
    // Whatever the bot did, it never answered a decision that is not its own: the log shows only its side's orders
    // until the decision passed to the human, where it waits.
    const owner = session!.engine.currentDecision(session!.state)!.owner;
    if (owner === human) {
      const count = session!.actionCount;
      await wait(5_000);
      expect(session!.actionCount).toBe(count);
      expect(computer!.thinking).toBe(false);
    }
  });

  it('reports the started bot as <id>@<version>, not a bot id', async () => {
    render({ seat: null });
    const first = session!.engine.currentDecision(session!.state)!.owner;
    expect(computer!.botVersion).toBeNull();
    render({ seat: { side: first, bot: 'random' }, speed: 'fast' });
    await wait(300);
    expect(computer!.botVersion).toBe(`random@${BOTS['random']!.version}`);
    expect(computer!.botVersion).toMatch(/^random@\d/);
  });

  it('does nothing without a seat or while paused', async () => {
    render({ seat: null, speed: 'fast' });
    await wait(5_000);
    expect(session!.actionCount).toBe(0);
    const first = session!.engine.currentDecision(session!.state)!.owner;
    render({ seat: { side: first, bot: 'random' }, speed: 'fast', paused: true });
    await wait(5_000);
    expect(session!.actionCount).toBe(0);
    render({ seat: { side: first, bot: 'random' }, speed: 'fast', paused: false });
    await wait(5_000);
    expect(session!.actionCount).toBeGreaterThan(0);
  });

  it('waits longer at a slower speed', async () => {
    render({ seat: null });
    const first = session!.engine.currentDecision(session!.state)!.owner;
    render({ seat: { side: first, bot: 'random' }, speed: 'slow' });
    await wait(300);
    expect(session!.actionCount).toBe(0);
    await wait(1_500);
    expect(session!.actionCount).toBeGreaterThan(0);
  });

  it('ignores a decision that finishes after the state has changed', async () => {
    let release: (() => void) | null = null;
    let chosen = 0;
    const slow: BotRuntime = {
      ...BOTS['random']!,
      id: 'slow-test',
      start: async () => ({
        choose: async ({ legal }) => {
          chosen++;
          await new Promise<void>((resolve) => (release = resolve));
          return legal[0]!;
        },
        dispose: () => {},
      }),
    };
    BOTS['slow-test'] = slow;
    try {
      render({ seat: null });
      const first = session!.engine.currentDecision(session!.state)!.owner;
      render({ seat: { side: first, bot: 'slow-test' }, speed: 'fast' });
      for (let i = 0; i < 10 && chosen === 0; i++) await wait(70);
      expect(chosen).toBe(1);
      expect(session!.actionCount).toBe(0);
      // The state moves on while the bot is still working: an outside action (the human's undo, a replayed move).
      const legal = session!.engine.legalActions(session!.state, first);
      const outside = legal.find((a) => a.type === 'endPhase') ?? legal[0]!;
      const { side: _s, decisionId: _d, ...order } = outside;
      await reactAct(async () => {
        expect(session!.act(order)).toBeNull();
      });
      expect(session!.actionCount).toBe(1);
      expect(actCalls).toBe(1);
      // The stale answer arrives: it must not be played.
      await reactAct(async () => {
        release?.();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(release).not.toBeNull();
      expect(session!.actionCount).toBe(1);
      expect(actCalls).toBe(1);
    } finally {
      delete BOTS['slow-test'];
    }
  });

  it('shows an error and stays paused for a remote bot that is not registered, without falling back to random', async () => {
    render({ seat: null });
    const first = session!.engine.currentDecision(session!.state)!.owner;
    render({ seat: { side: first, bot: 'remote:ghost' }, speed: 'fast' });
    await wait(5_000);
    expect(computer!.error).toContain('remote:ghost');
    expect(computer!.thinking).toBe(false);
    expect(session!.actionCount).toBe(0);
  });

  it('plays with a remote bot once it is registered', async () => {
    const remote: BotRuntime = { ...BOTS['random']!, id: 'remote:t', name: 'T' };
    registerBot(remote);
    try {
      render({ seat: null });
      const first = session!.engine.currentDecision(session!.state)!.owner;
      render({ seat: { side: first, bot: 'remote:t' }, speed: 'fast' });
      await wait(5_000);
      expect(computer!.error).toBeNull();
      expect(session!.actionCount).toBeGreaterThan(0);
    } finally {
      unregisterBot('remote:t');
    }
  });

  it('shows the error of a remote bot whose choose fails and plays nothing', async () => {
    const broken: BotRuntime = {
      ...BOTS['random']!,
      id: 'remote:broken',
      start: async () => ({ choose: async () => Promise.reject(new Error('https://x.example/choose answered HTTP 500')), dispose: () => {} }),
    };
    registerBot(broken);
    try {
      render({ seat: null });
      const first = session!.engine.currentDecision(session!.state)!.owner;
      render({ seat: { side: first, bot: 'remote:broken' }, speed: 'fast' });
      await wait(5_000);
      expect(computer!.error).toContain('HTTP 500');
      expect(session!.actionCount).toBe(0);
    } finally {
      unregisterBot('remote:broken');
    }
  });
});
