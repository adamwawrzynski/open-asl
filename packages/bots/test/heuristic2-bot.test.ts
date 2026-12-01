import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { redactState, secretLengthParams } from '@asl/rules';
import type { Action, SideId } from '@asl/engine';
import { findBot, heuristic2Bot, makeHeuristic2Bot, passBot, randomBot } from '../src';
import type { BotChoose, BotRuntime } from '../src';
import { DEFAULT_PARAMS2, mergeParams2 } from '../src/heuristic2/params';
import { isH2End, narrowestEnd } from '../src/heuristic2/context';
import { createHeuristic2Policy, policyDiagnostics } from '../src/heuristic2/policy';
import { advanceUntil, attackerOf, playMatch } from './harness';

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
    // Plan tunables (Task 5): the demand floor, the blocker reach and the vehicle range.
    expect(DEFAULT_PARAMS2.pMinDemand).toBe(1);
    expect(DEFAULT_PARAMS2.pBlockerRangeFactor).toBe(2);
    expect(DEFAULT_PARAMS2.pVehicleRange).toBe(6);
    expect(mergeParams2({ pMinDemand: 2 }).pMinDemand).toBe(2);
    expect(Object.keys(DEFAULT_PARAMS2)).toHaveLength(47);
    expect(DEFAULT_PARAMS2.fireEndBelow).toBe(0.3);
    expect(DEFAULT_PARAMS2.pDefFireEndBelow).toBe(0.15);
    expect(mergeParams2({ pDefFireEndBelow: 0.2 }).pDefFireEndBelow).toBe(0.2);
    // The defender reads the attacker's achieved reversible goals (1, the fixed behaviour) or drops them (0, the pre-fix one).
    expect(DEFAULT_PARAMS2.pDefKeepAchieved).toBe(1);
    expect(mergeParams2({ pDefKeepAchieved: 0 }).pDefKeepAchieved).toBe(0);
    expect(mergeParams2({ pDefKeepAchieved: true as unknown as number }).pDefKeepAchieved).toBe(1);
  });
});

describe('registry', () => {
  it('registers heuristic2', () => {
    expect(findBot('heuristic2')).toBe(heuristic2Bot);
    expect(heuristic2Bot.id).toBe('heuristic2');
    expect(heuristic2Bot.name).toBe('Heuristic 2.1 (maneuver-first, defender fix)');
    expect(heuristic2Bot.version).toBe('2.1');
    expect(heuristic2Bot.describe().params).toEqual(DEFAULT_PARAMS2);
    expect(makeHeuristic2Bot({ wFire: 2 }).describe().paramsHash).not.toBe(heuristic2Bot.describe().paramsHash);
    for (const over of [{ pMinDemand: 2 }, { pBlockerRangeFactor: 1 }, { pVehicleRange: 4 }]) {
      expect(makeHeuristic2Bot(over).describe().paramsHash).not.toBe(heuristic2Bot.describe().paramsHash);
    }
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

  /** Most non-end actions (H2's reading: `vmove.end` is an end, see `isH2End`) of the lma-4 attacker in one (turn, phase). */
  async function maxPerPair(over: Partial<typeof DEFAULT_PARAMS2>) {
    const sc = scenarioById('lma-4')!;
    const side = attackerOf(sc);
    const counts = new Map<string, number>();
    const m = await playMatch({
      scenario: sc,
      seed: 'd0',
      bots: seat(sc, side, makeHeuristic2Bot(over), randomBot),
      onDecision: (ev) => {
        if (ev.side !== side || isH2End(ev.action)) return;
        const k = `${ev.view.turn}|${ev.view.phase}`;
        counts.set(k, (counts.get(k) ?? 0) + 1);
      },
    });
    expect(m.capped).toBe(false);
    return { max: Math.max(0, ...counts.values()), harness: m.sides[side]!.maxNonEndPerPair };
  }

  it('caps actions per phase: the cap binds and is hit', async () => {
    // With the defaults the same game has a pair above 3, so a cap of 3 binds; with the cap the most is exactly 3.
    const free = await maxPerPair({});
    expect(free.max).toBeGreaterThan(3);
    const capped = await maxPerPair({ maxActionsPerPhase: 3 });
    expect(capped.max).toBe(3);
    // lma-4 has no vehicles, so the harness (whose `isEndAction` lacks `vmove.end`) counts the same.
    expect(capped.harness).toBe(3);
  }, 120_000);

  it('at the cap with no end action legal still takes a legal action', async () => {
    const sc = scenarioById('demo-crossroads')!;
    const side = attackerOf(sc);
    const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.phase === 'MPh' && s.attacker === side });
    const view = redactState(engine, state, side);
    const nonEnd = engine.legalActions(state, side).filter((a) => !isH2End(a));
    expect(nonEnd.length).toBeGreaterThan(0);
    const policy = createHeuristic2Policy({ scenario: sc, side, engine, seed: 'd0' }, { ...DEFAULT_PARAMS2, maxActionsPerPhase: 1 });
    const legal = [nonEnd[0]!];
    const req = { view, legal, rand: () => 0.5 } as unknown as BotChoose;
    expect(policy(req)).toBe(legal[0]); // the first non-end action of the pair reaches the cap
    expect(policy(req)).toBe(legal[0]); // at the cap, with nothing to end with
  }, 120_000);

  it('never rejects: a throw in the plan / handler step is counted and a legal action still comes back', async () => {
    const sc = scenarioById('demo-crossroads')!;
    const side = attackerOf(sc);
    const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.phase === 'MPh' && s.attacker === side });
    const view = redactState(engine, state, side);
    const legal = engine.legalActions(state, side);
    expect(legal.length).toBeGreaterThan(0);
    // `onPlan` runs inside `currentPlan`, i.e. inside step (P): a throwing hook forces the guard.
    const policy = createHeuristic2Policy({ scenario: sc, side, engine, seed: 'd0' }, DEFAULT_PARAMS2, {
      onPlan: () => {
        throw new Error('forced');
      },
    });
    const before = policyDiagnostics.dispatchErrors;
    const a = policy({ view, legal, rand: () => 0.5 } as unknown as BotChoose);
    expect(legal).toContain(a);
    expect(policyDiagnostics.dispatchErrors).toBe(before + 1);
    expect(isH2End(a) || a === legal[0]).toBe(true);
  }, 120_000);

  it('counts vmove.end as an end action', () => {
    expect(isH2End({ type: 'vmove.end' } as Action)).toBe(true);
    expect(isH2End({ type: 'move.end' } as Action)).toBe(true);
    expect(isH2End({ type: 'vmove.start' } as Action)).toBe(false);
  });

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
