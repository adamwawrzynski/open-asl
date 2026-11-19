// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act as reactAct, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { scenarioById } from '@asl/content';
import { useLocalGame, type Session } from '../src/game/session';
import { useComputerOpponent, type ComputerSeat, type ComputerSpeed } from '../src/ai';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const scenario = scenarioById('sk-s7')!;

let session: Session | null = null;
let computer: ReturnType<typeof useComputerOpponent> | null = null;
function Harness({ seat, paused, speed, moved }: { seat: ComputerSeat | null; paused?: boolean; speed?: ComputerSpeed; moved?: (ms: number) => void }) {
  const s = useLocalGame(scenario, 'hook-test');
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
});

const render = (props: Parameters<typeof Harness>[0]) => reactAct(() => root!.render(createElement(Harness, props)));
const wait = (ms: number) => reactAct(() => vi.advanceTimersByTimeAsync(ms));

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
});
