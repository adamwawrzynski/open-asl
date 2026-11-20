import { describe, expect, it } from 'vitest';
import { scenarioById, newGame } from '@asl/content';
import { rngFor } from '@asl/bots';
import { STUB_DEFAULT_SIMS, makeStubSearchBot, stubSearchesIn } from './helpers/stubSearchBot';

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
    const bot = makeStubSearchBot({ sims: 8, workMs: 120, sliceMs: 30 });
    await choose(bot);
    expect(bot.stepsDone).toBe(120);
    expect(bot.slices.length).toBeGreaterThanOrEqual(4);
    expect(bot.slices.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(120);
    expect(Math.max(...bot.slices)).toBeLessThan(100);
  });

  it('never yields with sliceMs Infinity: one slice holds all the work', async () => {
    const bot = makeStubSearchBot({ sims: 8, workMs: 60, sliceMs: Infinity });
    await choose(bot);
    expect(bot.slices).toHaveLength(1);
    expect(bot.slices[0]).toBeGreaterThanOrEqual(60);
  });

  it('picks the same action with and without yielding', async () => {
    const yielding = await choose(makeStubSearchBot({ sims: 8, workMs: 70, sliceMs: 30 }));
    const straight = await choose(makeStubSearchBot({ sims: 8, workMs: 70, sliceMs: Infinity }));
    expect(yielding.action).toEqual(straight.action);
  });

  it('stops at the next yield when aborted, and not at all when already aborted', async () => {
    const controller = new AbortController();
    const bot = makeStubSearchBot({ sims: 8, workMs: 400, sliceMs: 30 });
    setTimeout(() => controller.abort(), 40);
    await expect(choose(bot, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(bot.stepsDone).toBeLessThan(100);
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
