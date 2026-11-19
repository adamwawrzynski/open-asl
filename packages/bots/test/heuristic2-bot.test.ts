import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { secretLengthParams } from '@asl/rules';
import type { Action, SideId } from '@asl/engine';
import { findBot, heuristic2Bot, isEndAction, makeHeuristic2Bot, passBot, randomBot } from '../src';
import type { BotRuntime } from '../src';
import { DEFAULT_PARAMS2, mergeParams2 } from '../src/heuristic2/params';
import { narrowestEnd } from '../src/heuristic2/context';
import { attackerOf, playMatch } from './harness';

/** `bot` on `side`, `opp` on every other side. */
function seat(sc: { sides: { side: SideId }[] }, side: SideId, bot: BotRuntime, opp: BotRuntime): Record<SideId, BotRuntime> {
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === side ? bot : opp;
  return bots;
}

describe('mergeParams2', () => {
  it('returns the defaults, applies finite overrides and drops stray ones', () => {
    expect(mergeParams2()).toEqual(DEFAULT_PARAMS2);
    expect(mergeParams2({ wFire: 2 }).wFire).toBe(2);
    const m = mergeParams2({ wFire: NaN, pStopThreat: Infinity, wKill: undefined });
    expect(m.wFire).toBe(1);
    expect(m.pStopThreat).toBe(2);
    expect(m.wKill).toBe(1.2);
    expect(mergeParams2({ useCcAdvance: 0 as unknown as boolean }).useCcAdvance).toBe(true);
    expect('bogus' in mergeParams2({ bogus: 1 } as never)).toBe(false);
    expect(mergeParams2({ vehiclesEnter: false }).vehiclesEnter).toBe(false);
    expect(DEFAULT_PARAMS2.wFire).toBe(1);
    expect(DEFAULT_PARAMS2.useCcAdvance).toBe(true);
  });
});

describe('registry', () => {
  it('registers heuristic2', () => {
    expect(findBot('heuristic2')).toBe(heuristic2Bot);
    expect(heuristic2Bot.id).toBe('heuristic2');
    expect(heuristic2Bot.name).toBe('Heuristic 2 (maneuver-first)');
    expect(heuristic2Bot.version).toBe('2.0');
    expect(heuristic2Bot.describe().params).toEqual(DEFAULT_PARAMS2);
    expect(makeHeuristic2Bot({ wFire: 2 }).describe().paramsHash).not.toBe(heuristic2Bot.describe().paramsHash);
  });
});

describe('narrowestEnd', () => {
  it('prefers the narrowest end action', () => {
    const a = (type: string): Action => ({ type }) as Action;
    expect(narrowestEnd([a('endPhase'), a('move.end'), a('defPass')])?.type).toBe('move.end');
    expect(narrowestEnd([a('endPhase'), a('vmove.end'), a('defPass')])?.type).toBe('vmove.end');
    expect(narrowestEnd([a('endPhase'), a('defPass')])?.type).toBe('defPass');
    expect(narrowestEnd([a('move.start'), a('endPhase')])?.type).toBe('endPhase');
    expect(narrowestEnd([a('move.start')])).toBeUndefined();
  });
});

describe('heuristic2 skeleton', () => {
  it.each(['demo-crossroads', 'lma-4', 'sk-s34'])('plays legal games on %s', async (id) => {
    const sc = scenarioById(id)!;
    for (const side of sc.sides.map((s) => s.side)) {
      const m = await playMatch({ scenario: sc, seed: 'd0', bots: seat(sc, side, heuristic2Bot, randomBot), checkRedaction: true });
      expect(m.capped).toBe(false);
    }
  }, 120_000);

  it('caps actions per phase', async () => {
    const sc = scenarioById('demo-crossroads')!;
    const side = attackerOf(sc);
    const counts = new Map<string, number>();
    const m = await playMatch({
      scenario: sc,
      seed: 'd0',
      bots: seat(sc, side, makeHeuristic2Bot({ maxActionsPerPhase: 3 }), randomBot),
      onDecision: (ev) => {
        if (ev.side !== side || isEndAction(ev.action)) return;
        const k = `${ev.view.turn}|${ev.view.phase}`;
        counts.set(k, (counts.get(k) ?? 0) + 1);
      },
    });
    for (const n of counts.values()) expect(n).toBeLessThanOrEqual(3);
    expect(m.sides[side]!.maxNonEndPerPair).toBeLessThanOrEqual(3);
  }, 120_000);

  it('records the longest secret length as the attacker', async () => {
    const sc = scenarioById('sk-s36')!;
    const ru = attackerOf(sc);
    expect(ru).toBe('ru');
    const { engine, state } = newGame(sc, 'd0', { los: 'grid' });
    const options = secretLengthParams(engine.env(state))!.options;
    const max = options.reduce((best, o, i) => (o.turns > options[best]!.turns ? i : best), 0);
    let chosen: Action | undefined;
    await playMatch({
      scenario: sc,
      seed: 'd0',
      bots: seat(sc, ru, heuristic2Bot, passBot),
      stepCap: 40,
      onDecision: (ev) => {
        if (ev.side === ru && ev.action.type === 'length.choose') chosen ??= ev.action;
      },
    });
    expect(chosen).toBeDefined();
    expect(options.length).toBeGreaterThan(1);
    expect(chosen!.option).toBe(max);
  }, 120_000);

  it('records the fewest turns when secretLengthLongest is off', async () => {
    const sc = scenarioById('sk-s36')!;
    const ru = attackerOf(sc);
    const { engine, state } = newGame(sc, 'd0', { los: 'grid' });
    const options = secretLengthParams(engine.env(state))!.options;
    const min = options.reduce((best, o, i) => (o.turns < options[best]!.turns ? i : best), 0);
    let chosen: Action | undefined;
    await playMatch({
      scenario: sc,
      seed: 'd0',
      bots: seat(sc, ru, makeHeuristic2Bot({ secretLengthLongest: false }), passBot),
      stepCap: 40,
      onDecision: (ev) => {
        if (ev.side === ru && ev.action.type === 'length.choose') chosen ??= ev.action;
      },
    });
    expect(chosen!.option).toBe(min);
  }, 120_000);

  it('is deterministic', async () => {
    const sc = scenarioById('demo-crossroads')!;
    const side = attackerOf(sc);
    const a = await playMatch({ scenario: sc, seed: 'd1', bots: seat(sc, side, heuristic2Bot, randomBot) });
    const b = await playMatch({ scenario: sc, seed: 'd1', bots: seat(sc, side, heuristic2Bot, randomBot) });
    expect(a.actions.length).toBeGreaterThan(0);
    expect(b.actions).toEqual(a.actions);
  }, 120_000);
});
