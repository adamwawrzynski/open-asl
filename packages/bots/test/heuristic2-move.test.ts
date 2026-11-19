import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { exitVp, redactState, statics, vehicleExitVp } from '@asl/rules';
import type { Action, Engine, GameState, PieceId, SideId } from '@asl/engine';
import { heuristic2Bot, makeHeuristic2Bot, passBot, randomBot } from '../src';
import type { BotRuntime } from '../src';
import { newMemory } from '../src/heuristic2/context';
import type { H2Context, H2Memory } from '../src/heuristic2/context';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import { currentPlan } from '../src/heuristic2/plan';
import { advanceUntil, attackerOf, playMatch } from './harness';
import type { MatchRecord } from './harness';

/** `bot` on `side`, `opp` on every other side. */
function seat(sc: { sides: { side: SideId }[] }, side: SideId, bot: BotRuntime, opp: BotRuntime): Record<SideId, BotRuntime> {
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === side ? bot : opp;
  return bots;
}

/** H2 as the attacker of `id` against `opp` with seed `seed`. */
async function attack(id: string, seed: string, opp: BotRuntime = passBot, onDecision?: Parameters<typeof playMatch>[0]['onDecision']): Promise<MatchRecord> {
  const sc = scenarioById(id)!;
  return playMatch({ scenario: sc, seed, bots: seat(sc, attackerOf(sc), heuristic2Bot, opp), onDecision });
}

/** Infantry (squads, half-squads, crews, leaders) of `side` in `state`, eliminated ones included. */
function infantryOf(engine: Engine, state: GameState, side: SideId): PieceId[] {
  const counters = statics(engine.env(state)).counters;
  return Object.values(state.pieces)
    .filter((p) => p.side === side && ['squad', 'hs', 'crew', 'leader'].includes(counters[p.defId]?.kind ?? ''))
    .map((p) => p.id)
    .sort();
}

describe('heuristic2 movement vs pass', () => {
  const crossroads: MatchRecord[] = [];

  it.each(['d0', 'd1', 'd2'])('demo-crossroads %s wins', async (seed) => {
    const m = await attack('demo-crossroads', seed);
    crossroads.push(m);
    expect(m.capped).toBe(false);
    expect(m.winner).toBe(m.attacker);
    expect(m.sides[m.attacker]!.actions).toBeLessThanOrEqual(1500);
  }, 120_000);

  it('demo-crossroads: fewer than 15% zero-step moves across the three games', () => {
    expect(crossroads).toHaveLength(3);
    const starts = crossroads.reduce((s, m) => s + m.sides[m.attacker]!.moveStarts, 0);
    const zero = crossroads.reduce((s, m) => s + m.sides[m.attacker]!.zeroStepMoves, 0);
    expect(starts).toBeGreaterThan(0);
    expect(zero / starts).toBeLessThan(0.15);
  });

  it.each(['sk-s7', 'sk-s8'])('%s d0 wins', async (id) => {
    const m = await attack(id, 'd0');
    expect(m.capped).toBe(false);
    expect(m.winner).toBe(m.attacker);
  }, 120_000);

  it('sk-s29 d0: the entering force enters, is not annihilated, and wins', async () => {
    const sc = scenarioById('sk-s29')!;
    const am = attackerOf(sc);
    const { engine } = newGame(sc, 'd0', { los: 'grid' });
    let checked = false;
    const m = await attack('sk-s29', 'd0', passBot, (ev) => {
      if (checked || ev.side !== am || ev.real.turn < 2) return;
      checked = true;
      // At the first am decision of Turn 2 every am infantry unit still in play is on the map.
      for (const id of infantryOf(engine, ev.real, am)) {
        const loc = ev.real.pieces[id]!.loc;
        expect(loc.kind === 'hex' || loc.kind === 'eliminated' ? loc.kind : `${id}:${loc.kind}`).toBe('hex');
      }
    });
    expect(checked).toBe(true);
    expect(m.reason === 'annihilation' && m.winner !== am).toBe(false);
    expect(m.winner).toBe(am);
  }, 120_000);

  it('sk-s30 d0: the infantry exits at least 4 VP', async () => {
    const sc = scenarioById('sk-s30')!;
    const am = attackerOf(sc);
    let last: GameState | undefined;
    const m = await attack('sk-s30', 'd0', passBot, (ev) => (last = ev.real));
    expect(m.capped).toBe(false);
    // The final state: replay the last action on the last state seen.
    const { engine } = newGame(sc, 'd0', { los: 'grid' });
    const final = engine.submit(last!, m.actions[m.actions.length - 1]!).state;
    const env = engine.env(final);
    expect(exitVp(env, am) - vehicleExitVp(env, am)).toBeGreaterThanOrEqual(4);
  }, 120_000);

  it('is deterministic: demo-crossroads vs random d0 twice gives the same actions', async () => {
    const a = await attack('demo-crossroads', 'd0', randomBot);
    const b = await attack('demo-crossroads', 'd0', randomBot);
    expect(a.actions).toEqual(b.actions);
  }, 120_000);
});

describe('plan refresh after a move', () => {
  it('refreshPaths runs once a stack has moved (planSig changes) and only then', async () => {
    const sc = scenarioById('demo-crossroads')!;
    const am = attackerOf(sc);
    const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.phase === 'MPh' && s.attacker === am && amOnMapTurn1(s) });
    const mem: H2Memory = newMemory();
    const init = { scenario: sc, side: am, engine, seed: 'd0' };
    const plans: unknown[] = [];
    const ctxOf = (s: GameState): H2Context => {
      const view = redactState(engine, s, am);
      return { env: engine.env(view), view, side: am, legal: engine.legalActions(s, am), rand: () => 0, p: DEFAULT_PARAMS2, mem, init, hooks: { onPlan: (pl) => plans.push(pl) } };
    };
    const p1 = currentPlan(ctxOf(state));
    const sig1 = mem.planSig;
    expect(plans).toHaveLength(1);
    // No change: the same plan, no refresh.
    expect(currentPlan(ctxOf(state))).toBe(p1);
    expect(plans).toHaveLength(1);

    // Move the first MANEUVER stack one hex along its path and end the move.
    const mover = p1.assignments.find((a) => a.role === 'maneuver' && !a.stack.offboard && (a.path?.hexes.length ?? 0) >= 2)!;
    expect(mover).toBeDefined();
    let s = state;
    const take = (pick: (a: Action) => boolean, what: string) => {
      const a = engine.legalActions(s, am).find(pick);
      expect(a, `${what} legal`).toBeDefined();
      s = engine.submit(s, a!).state;
    };
    take((a) => a.type === 'move.start' && [...(a.units as PieceId[])].sort().join(',') === mover.stack.key, 'move.start');
    take((a) => a.type === 'move.step' && a.to === mover.path!.hexes[1], 'move.step');
    take((a) => a.type === 'move.end', 'move.end');

    const p2 = currentPlan(ctxOf(s));
    expect(plans).toHaveLength(2);
    expect(p2).not.toBe(p1);
    expect(p2.key).toBe(p1.key);
    expect(mem.planSig).not.toBe(sig1);
    // The moved stack keeps its assignment; every unmoved MANEUVER stack's path starts at its own hex.
    expect(p2.byUnit.get(mover.stack.units[0]!)?.role).toBe('maneuver');
    for (const a of p2.assignments) {
      if (a.role === 'maneuver' && a.stack.key !== mover.stack.key) expect(a.path!.hexes[0]).toBe(a.stack.hex);
    }
    // And again no refresh without another move.
    expect(currentPlan(ctxOf(s))).toBe(p2);
    expect(plans).toHaveLength(2);
  }, 120_000);
});

/** The am MPh decision of Turn 1 with at least one am unit on the map. */
function amOnMapTurn1(s: GameState): boolean {
  return s.turn === 1 && Object.values(s.pieces).some((p) => p.side === 'am' && p.loc.kind === 'hex');
}
