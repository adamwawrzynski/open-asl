// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act as reactAct, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { scenarioById } from '@asl/content';
import { registerBot, unregisterBot } from '@asl/bots';
import { useLocalGame, type Session } from '../src/game/session';
import { useComputerOpponent } from '../src/ai';
import { meetsBound } from '../src/ai/levels';
import { STUB_BOT_ID, makeStubSearchBot, virtualClock, type StubClock, type StubSearchBot, type StubSearchConfig } from './helpers/stubSearchBot';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The app driver (`useComputerOpponent`) against the stub search bot, on a virtual clock: the stub's work advances a
 * counter, not the wall clock, so no result depends on how loaded the machine is (APP-005).
 */
const scenario = scenarioById('sk-s7')!;
/** `MOVE_DELAY_MS.fast`: the pause before the computer starts to think. */
const FAST_DELAY = 60;

let session: Session | null = null;
let computer: ReturnType<typeof useComputerOpponent> | null = null;
/** Every order the driver submitted to the game, in order (an outside move made by the test is not in it). */
let submitted: unknown[] = [];
let root: Root | null = null;
let stub: StubSearchBot;
/** Resolvers of the stub's pending yields, when it is built with `held`. */
let gates: (() => void)[] = [];

function Harness({ paused }: { paused?: boolean }) {
  const played = useLocalGame(scenario, 'driver-test');
  const s: Session = { ...played, act: (a) => (submitted.push(a), played.act(a)) };
  session = s;
  // The seat stays on the side that moves first, so that the bot is started once.
  const [first] = useState(() => played.engine.currentDecision(played.state)!.owner);
  computer = useComputerOpponent(s, scenario.id, [], { side: first, bot: STUB_BOT_ID }, { speed: 'fast', paused });
  return null;
}
const render = (props: { paused?: boolean } = {}) => reactAct(() => root!.render(createElement(Harness, props)));
async function wait(ms: number) {
  for (let left = ms; left > 0; left -= 50) await reactAct(() => vi.advanceTimersByTimeAsync(Math.min(50, left)));
}
/** Registers a stub with the given work; `held` makes every yield wait until the test lets it go. */
function useStub(config: Omit<StubSearchConfig, 'sims' | 'clock' | 'yieldTurn'> & { held?: boolean; clock?: StubClock }) {
  const { held, clock, ...rest } = config;
  stub = makeStubSearchBot({
    sims: 32,
    clock: clock ?? virtualClock(),
    ...rest,
    ...(held ? { yieldTurn: () => new Promise<void>((resolve) => gates.push(resolve)) } : {}),
  });
  registerBot(stub);
}
const letGo = () => reactAct(async () => {
  gates.splice(0).forEach((g) => g());
  await vi.advanceTimersByTimeAsync(0);
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  root = createRoot(document.createElement('div'));
  submitted = [];
  gates = [];
});
afterEach(() => {
  reactAct(() => root?.unmount());
  root = null;
  vi.useRealTimers();
  unregisterBot(STUB_BOT_ID);
  session = null;
  computer = null;
});

describe('the search through the app driver [APP-005]', () => {
  it('no uninterrupted slice exceeds the bound inside one long rollout, and the answer comes after all the work', async () => {
    useStub({ workMs: 400, stepMs: 1, sliceMs: 30 });
    await render();
    let stepsAtFirstMove = -1;
    for (let i = 0; i < 20 && submitted.length === 0; i++) {
      await wait(50);
      if (submitted.length > 0) stepsAtFirstMove = stub.stepsDone;
    }
    expect(submitted.length).toBeGreaterThan(0);
    expect(stepsAtFirstMove).toBe(400);
    expect(stub.slices.length).toBeGreaterThanOrEqual(13);
    expect(Math.max(...stub.slices)).toBeLessThanOrEqual(30);
    expect(meetsBound(stub.slices)).toBe(true);
  });

  it('the same harness does see a violation: a search that never yields blocks for its whole work', async () => {
    useStub({ workMs: 400, stepMs: 1, sliceMs: Infinity });
    await render();
    await wait(FAST_DELAY + 50);
    expect(stub.slices[0]).toBe(400);
    expect(meetsBound(stub.slices)).toBe(false);
  });

  it('thinking stays on for the whole search, between slices too', async () => {
    const clock = virtualClock();
    const seen: boolean[] = [];
    useStub({ workMs: 120, sliceMs: 30, held: true, clock: { now: clock.now, burn: (ms) => (clock.burn(ms), seen.push(computer!.thinking)) } });
    await render();
    expect(computer!.thinking).toBe(true);
    await wait(FAST_DELAY + 10);
    // Held at the first yield: the search has worked one slice and is not done.
    expect(gates).toHaveLength(1);
    expect(stub.stepsDone).toBe(30);
    expect(computer!.thinking).toBe(true);
    expect(submitted).toHaveLength(0);
    for (const done of [60, 90]) {
      await letGo();
      expect(gates).toHaveLength(1);
      expect(stub.stepsDone).toBe(done);
      expect(computer!.thinking).toBe(true);
    }
    // The last slice finishes the search: the answer is played (and the decision then passes to the human).
    await letGo();
    expect(stub.stepsDone).toBe(120);
    expect(submitted.length).toBeGreaterThan(0);
    expect(seen.length).toBeGreaterThanOrEqual(120);
    expect(seen.every(Boolean)).toBe(true);
  });
});

describe('leaving a search [APP-005]', () => {
  /** Starts a search and holds it at its first yield, after one slice (30 steps) of work. */
  async function holdAtFirstYield() {
    useStub({ workMs: 400, sliceMs: 30, held: true });
    await render();
    await wait(FAST_DELAY + 10);
    expect(gates).toHaveLength(1);
    expect(stub.stepsDone).toBe(30);
    expect(submitted).toHaveLength(0);
  }

  it('unmounting stops the search within one slice and applies no move', async () => {
    await holdAtFirstYield();
    await reactAct(async () => root!.unmount());
    root = null;
    expect(stub.disposed).toBe(1);
    await letGo();
    await wait(1_000);
    expect(stub.stepsDone).toBe(30);
    expect(submitted).toHaveLength(0);
    expect(gates).toHaveLength(0);
  });

  it('pausing stops the search within one slice, applies no move and starts none while paused', async () => {
    await holdAtFirstYield();
    await render({ paused: true });
    await letGo();
    await wait(1_000);
    expect(stub.stepsDone).toBe(30);
    expect(submitted).toHaveLength(0);
    expect(gates).toHaveLength(0);
  });

  it('an outside move (undo, a replayed move) stops the search within one slice and the old answer is not played', async () => {
    await holdAtFirstYield();
    const legal = session!.engine.legalActions(session!.state, session!.engine.currentDecision(session!.state)!.owner);
    const outside = legal.find((a) => a.type === 'endPhase') ?? legal[0]!;
    const { side: _s, decisionId: _d, ...order } = outside;
    await reactAct(async () => {
      expect(session!.act(order)).toBeNull();
    });
    expect(submitted).toHaveLength(1);
    // The old search is let go before the new one has started (it waits the move delay): it does no further work.
    await letGo();
    expect(stub.stepsDone).toBe(30);
    expect(submitted).toHaveLength(1);
  });
});

describe('yielding does not change the move [APP-005]', () => {
  async function firstMove(sliceMs: number) {
    root = createRoot(document.createElement('div'));
    submitted = [];
    useStub({ workMs: 400, sliceMs });
    await render();
    for (let i = 0; i < 20 && submitted.length === 0; i++) await wait(50);
    const move = submitted[0];
    reactAct(() => root!.unmount());
    root = null;
    unregisterBot(STUB_BOT_ID);
    return { move, slices: stub.slices.slice(0, 14) };
  }

  it('the same state and seed give the same action with sliceMs 30 and with Infinity', async () => {
    const yielding = await firstMove(30);
    const straight = await firstMove(Infinity);
    expect(yielding.move).toBeDefined();
    expect(yielding.move).toEqual(straight.move);
    // The two really did differ in how they worked.
    expect(yielding.slices.length).toBeGreaterThan(1);
    expect(straight.slices[0]).toBe(400);
  });
});
