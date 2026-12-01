import { describe, expect, it } from 'vitest';
import { scenarioById, newGame } from '@asl/content';
import { rngFor } from '@asl/bots';
import { STUB_DEFAULT_SIMS, makeStubSearchBot, stubSearchesIn, virtualClock } from './helpers/stubSearchBot';

const sc = scenarioById('sk-s7')!;

/** One real decision of the scenario, to hand the stub a genuine `legal` list. */
async function choose(bot: ReturnType<typeof makeStubSearchBot>, signal: AbortSignal = new AbortController().signal, seed = 'stub') {
  const { engine, state } = newGame(sc, 'stub-game');
  const side = engine.currentDecision(state)!.owner;
  const session = await bot.start({ scenario: sc, side, engine, seed });
  return { action: await session.choose({ view: state, legal: engine.legalActions(state, side), rand: rngFor(seed, side, 'stub'), signal }), session };
}

describe('the stub search bot [stub]', () => {
  it('has the SRC-009 shape: factory with sims, describe, predicate', () => {
    const bot = makeStubSearchBot({ sims: 8 });
    expect(bot.describe().params).toEqual({ sims: 8 });
    expect(stubSearchesIn('sk-s7')).toBe(true);
    expect(stubSearchesIn('lma-4')).toBe(false);
    expect(STUB_DEFAULT_SIMS).toBe(32);
  });

  it('rejects an invalid sims like the factory it stands for', () => {
    for (const sims of [0, -1, 1.5, Number.NaN]) expect(() => makeStubSearchBot({ sims })).toThrow(RangeError);
  });

  it('does its busy work in 1 ms steps and yields about every sliceMs', async () => {
    const bot = makeStubSearchBot({ sims: 8, workMs: 120, sliceMs: 30, clock: virtualClock() });
    await choose(bot);
    expect(bot.stepsDone).toBe(120);
    expect(bot.slices).toEqual([30, 30, 30, 30]);
  });

  it('never yields with sliceMs Infinity: one slice holds all the work', async () => {
    const bot = makeStubSearchBot({ sims: 8, workMs: 60, sliceMs: Infinity, clock: virtualClock() });
    await choose(bot);
    expect(bot.slices).toEqual([60]);
  });

  it('picks the same action with and without yielding', async () => {
    const yielding = await choose(makeStubSearchBot({ sims: 8, workMs: 70, sliceMs: 30 }));
    const straight = await choose(makeStubSearchBot({ sims: 8, workMs: 70, sliceMs: Infinity }));
    expect(yielding.action).toEqual(straight.action);
  });

  it('stops at the next yield when aborted, and not at all when already aborted', async () => {
    const controller = new AbortController();
    // The abort comes while the search waits at its first yield: it does one slice of work (30 steps) and no more.
    const bot = makeStubSearchBot({ sims: 8, workMs: 400, sliceMs: 30, clock: virtualClock(), yieldTurn: async () => controller.abort() });
    await expect(choose(bot, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(bot.stepsDone).toBe(30);
    const done = makeStubSearchBot({ sims: 8, workMs: 400 });
    controller.abort();
    await expect(choose(done, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(done.stepsDone).toBe(0);
  });

  it('counts disposed sessions', async () => {
    const bot = makeStubSearchBot({ sims: 8 });
    (await choose(bot)).session.dispose();
    expect(bot.disposed).toBe(1);
  });
});
