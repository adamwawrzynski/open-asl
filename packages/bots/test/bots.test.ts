import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { redactState } from '@asl/rules';
import type { Action, SideId } from '@asl/engine';
import { BOT_CHOICES, BOTS, decide, passBot, randomBot, resolveBot, rngFor } from '../src';
import type { BotSession } from '../src';

const sc = scenarioById('sk-s7')!;

describe('registry', () => {
  it('resolves ids, falling back to random', () => {
    expect(resolveBot('tactician')).toBe(randomBot);
    expect(resolveBot('nope')).toBe(randomBot);
    expect(resolveBot('pass')).toBe(passBot);
    // Object.prototype members are not bots.
    expect(resolveBot('toString')).toBe(randomBot);
    expect(resolveBot('constructor')).toBe(randomBot);
    expect(BOT_CHOICES.map((b) => b.id)).toEqual(['random', 'pass', 'heuristic', 'heuristic2', 'heuristic2-t0', 'heuristic2-d1', 'heuristic2-d2', 'heuristic2-f1', 'mcts2', 'heuristic2-v20']);
    expect(Object.keys(BOTS)).toEqual(['random', 'pass', 'heuristic', 'heuristic2', 'heuristic2-t0', 'heuristic2-d1', 'heuristic2-d2', 'heuristic2-f1', 'mcts2', 'heuristic2-v20']);
  });

  it('describes itself', () => {
    expect(randomBot.id).toBe('random');
    expect(randomBot.name).toBe('Random legal moves');
    expect(randomBot.version).toBe('1');
    expect(randomBot.describe().params).toEqual({});
    expect(passBot.name).toBe('Passive (ends every phase)');
    expect(randomBot.supports(sc, sc.sides[0]!.side)).toBe(true);
  });
});

describe('decide', () => {
  it('returns null for a side that does not own the decision', async () => {
    const { engine, state } = newGame(sc, 's', { los: 'grid' });
    const owner = engine.currentDecision(state)!.owner;
    const other = sc.sides.map((s) => s.side).find((s) => s !== owner)!;
    const session = await randomBot.start({ scenario: sc, side: other, engine, seed: 's' });
    expect(await decide(engine, state, other, session)).toBeNull();
  });

  it('returns a valid action for the owner', async () => {
    const { engine, state } = newGame(sc, 's', { los: 'grid' });
    const owner = engine.currentDecision(state)!.owner;
    const session = await randomBot.start({ scenario: sc, side: owner, engine, seed: 's' });
    const a = await decide(engine, state, owner, session, { rand: rngFor('s', owner, 'random') });
    expect(a).not.toBeNull();
    expect(engine.validate(state, a!)).toBeNull();
  });

  it('plays random vs pass to a result', async () => {
    const { engine, state: s0 } = newGame(sc, 's', { los: 'grid' });
    const sides = sc.sides.map((s) => s.side);
    const bots = [randomBot, passBot];
    const sessions = new Map<SideId, BotSession>();
    const rands = new Map<SideId, () => number>();
    for (const [i, side] of sides.entries()) {
      sessions.set(side, await bots[i]!.start({ scenario: sc, side, engine, seed: 's' }));
      rands.set(side, rngFor('s', side, bots[i]!.id));
    }
    let state = s0;
    let steps = 0;
    while (!state.result && steps < 4000) {
      const side = engine.currentDecision(state)!.owner;
      const a = await decide(engine, state, side, sessions.get(side)!, { rand: rands.get(side)! });
      expect(a).not.toBeNull();
      state = engine.submit(state, a!).state;
      steps++;
    }
    for (const s of sessions.values()) s.dispose();
    expect(state.result).toBeTruthy();
    expect(steps).toBeLessThanOrEqual(4000);
  });
});

describe('passBot', () => {
  it('chooses endPhase when legal, else the first legal action', async () => {
    const { engine, state } = newGame(sc, 's', { los: 'grid' });
    const owner = engine.currentDecision(state)!.owner;
    const session = await passBot.start({ scenario: sc, side: owner, engine, seed: 's' });
    const legal = engine.legalActions(state, owner);
    const view = redactState(engine, state, owner);
    const req = { view, legal, rand: () => 0, signal: new AbortController().signal };
    const picked = await session.choose(req);
    if (legal.some((a) => a.type === 'endPhase')) expect(picked.type).toBe('endPhase');
    const noEnd: Action[] = legal.filter((a) => !['endPhase', 'defPass', 'move.end'].includes(a.type));
    if (noEnd.length > 0) expect(await session.choose({ ...req, legal: noEnd })).toBe(noEnd[0]);
    const end: Action = { type: 'endPhase', side: owner, decisionId: 'd' };
    expect((await session.choose({ ...req, legal: [...noEnd, end] })).type).toBe('endPhase');
  });
});

describe('redactState timing (informational)', () => {
  it('logs the cost on sk-s35', () => {
    const big = scenarioById('sk-s35')!;
    const { engine, state } = newGame(big, 's', { los: 'grid' });
    const side = big.sides[0]!.side;
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) redactState(engine, state, side);
    console.log(`redactState sk-s35: ${((performance.now() - t0) / 20).toFixed(2)} ms/call`);
  });
});
