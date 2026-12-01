import { describe, expect, it } from 'vitest';
import { scenarioById } from '@asl/content';
import type { Action, SideId } from '@asl/engine';
import { isEndAction, passBot, randomBot, rngFor } from '../src';
import type { BotRuntime } from '../src';
import { advanceUntil, attackerOf, playMatch, wilsonLower } from './harness';

/** A bot that starts a move whenever it can, ends it at once (zero steps) and otherwise ends the phase. */
const zeroStepBot: BotRuntime = {
  id: 'zero-step',
  name: 'Zero-step test bot',
  version: '1',
  describe: () => ({ params: {}, paramsHash: 'zero-step' }),
  supports: () => true,
  start: async () => ({
    choose: async ({ legal }) => {
      const pick = (type: string): Action | undefined => legal.find((a) => a.type === type);
      return pick('move.start') ?? pick('move.end') ?? legal.find(isEndAction) ?? legal[0]!;
    },
    dispose: () => {},
  }),
};

describe('match harness', () => {
  it('creates one RNG per side per game', async () => {
    const sides: SideId[] = [];
    const rngFactory = (seed: string, side: SideId, botId: string): (() => number) => {
      sides.push(side);
      return rngFor(seed, side, botId);
    };
    const sc = scenarioById('sk-s8')!;
    const bots: Record<SideId, BotRuntime> = {};
    for (const s of sc.sides) bots[s.side] = s.side === attackerOf(sc) ? randomBot : passBot;
    await playMatch({ scenario: sc, seed: 'd0', bots, rngFactory });
    expect(sides).toHaveLength(2);
    expect(new Set(sides).size).toBe(2);
  }, 120_000);

  it('same seed gives the same game', async () => {
    const sc = scenarioById('demo-crossroads')!;
    const bots: Record<SideId, BotRuntime> = {};
    for (const s of sc.sides) bots[s.side] = randomBot;
    const a = await playMatch({ scenario: sc, seed: 'd0', bots });
    const b = await playMatch({ scenario: sc, seed: 'd0', bots });
    expect(a.actions.length).toBeGreaterThan(0);
    expect(b.actions).toEqual(a.actions);
  }, 120_000);

  it('random vs random sk-s34 finishes', async () => {
    const sc = scenarioById('sk-s34')!;
    const bots: Record<SideId, BotRuntime> = {};
    for (const s of sc.sides) bots[s.side] = randomBot;
    const m = await playMatch({ scenario: sc, seed: 'd0', bots });
    expect(m.capped).toBe(false);
    expect(m.steps).toBeLessThan(6000);
  }, 120_000);

  it('counts zero-step moves', async () => {
    const sc = scenarioById('demo-crossroads')!;
    const bots: Record<SideId, BotRuntime> = {};
    for (const s of sc.sides) bots[s.side] = zeroStepBot;
    const m = await playMatch({ scenario: sc, seed: 'd0', bots, stepCap: 400 });
    const side = attackerOf(sc);
    expect(m.sides[side]!.moveStarts).toBeGreaterThan(0);
    expect(m.sides[side]!.zeroStepMoves).toBe(m.sides[side]!.moveStarts);
  }, 120_000);

  it('checks redaction', async () => {
    const sc = scenarioById('lma-4')!;
    const bots: Record<SideId, BotRuntime> = {};
    for (const s of sc.sides) bots[s.side] = randomBot;
    await expect(playMatch({ scenario: sc, seed: 'd0', bots, stepCap: 300, checkRedaction: true })).resolves.toBeDefined();
  }, 120_000);

  it('advanceUntil stops at the first state satisfying the predicate', async () => {
    const sc = scenarioById('demo-crossroads')!;
    const { state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.turn >= 2 });
    expect(state.turn).toBe(2);
    expect(state.result).toBeNull();
  }, 120_000);
});

describe('wilsonLower', () => {
  it('is the lower bound of the 95% Wilson interval', () => {
    expect(wilsonLower(50, 100)).toBeCloseTo(0.4038, 3);
    expect(wilsonLower(0, 0)).toBe(0);
    expect(wilsonLower(9, 10)).toBeCloseTo(0.5958, 3);
  });
});
