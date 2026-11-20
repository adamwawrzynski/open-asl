import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { statics, vehicleExitVp } from '@asl/rules';
import type { Action, Engine, GameState, Piece, SideId } from '@asl/engine';
import { makeHeuristic2Bot, passBot } from '../src';
import type { BotRuntime } from '../src';
import { newMemory } from '../src/heuristic2/context';
import type { H2Context } from '../src/heuristic2/context';
import { DEFAULT_PARAMS2, mergeParams2 } from '../src/heuristic2/params';
import type { Heuristic2Params } from '../src/heuristic2/params';
import { buildTurnPlan } from '../src/heuristic2/plan';
import type { TurnPlan } from '../src/heuristic2/plan';
import { MAX_RESTARTS, chooseVehicle } from '../src/heuristic2/vehicle';
import { advanceUntil, attackerOf, playMatch } from './harness';
import type { DecisionEvent, MatchRecord } from './harness';

/** `bot` on `side`, `opp` on every other side. */
function seat(sc: { sides: { side: SideId }[] }, side: SideId, bot: BotRuntime, opp: BotRuntime): Record<SideId, BotRuntime> {
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === side ? bot : opp;
  return bots;
}

/** The pieces of `side` in `view` whose counter is a vehicle. */
function vehiclesOf(engine: Engine, view: GameState, side: SideId): Piece[] {
  const counters = statics(engine.env(view)).counters;
  return Object.values(view.pieces).filter((p) => p.side === side && counters[p.defId]?.kind === 'vehicle');
}

/** Replays the actions of a finished game and returns its final state. */
function finalState(engine: Engine, state: GameState, actions: Action[]): GameState {
  let s = state;
  for (const a of actions) s = engine.submit(s, a).state;
  return s;
}

async function play(id: string, side: SideId, over: Partial<Heuristic2Params> = {}, onDecision?: (ev: DecisionEvent) => void, seed = 'd0'): Promise<MatchRecord> {
  const sc = scenarioById(id)!;
  return playMatch({ scenario: sc, seed, bots: seat(sc, side, makeHeuristic2Bot(over), passBot), onDecision });
}

describe('sk-s28 vehicles enter', () => {
  it('every ge vehicle off board at the first ge MPh decision of Turn 1 is on the map or exited at the first ge decision of Turn 2', async () => {
    const sc = scenarioById('sk-s28')!;
    expect(attackerOf(sc)).toBe('ge');
    const { engine } = newGame(sc, 'd0', { los: 'grid' });
    let before: GameState | null = null;
    let after: GameState | null = null;
    await play('sk-s28', 'ge', {}, (ev) => {
      if (ev.side !== 'ge') return;
      if (before === null && ev.view.turn === 1 && ev.view.phase === 'MPh') before = ev.view;
      if (after === null && ev.view.turn === 2) after = ev.view;
    });
    const b = before as GameState | null;
    const a = after as GameState | null;
    expect(b).not.toBeNull();
    expect(a).not.toBeNull();
    const offBoard = vehiclesOf(engine, b!, 'ge').filter((p) => p.loc.kind === 'offboard');
    expect(offBoard.length).toBe(7);
    for (const v of offBoard) {
      const now = a!.pieces[v.id]!;
      const ok = now.loc.kind === 'hex' || (now.loc.kind === 'offboard' && now.loc.edge === 'exited');
      expect(ok, `${v.id} is at ${JSON.stringify(now.loc)}`).toBe(true);
    }
  }, 120_000);

  it('with vehiclesEnter false no vehicle starts', async () => {
    const m = await play('sk-s28', 'ge', { vehiclesEnter: false });
    expect(m.sides['ge']!.vmoveStarts).toBe(0);
  }, 120_000);
});

describe('no turret loop, no wreck', () => {
  it.each([
    ['sk-s28', 'ge'],
    ['demo-armor', 'am'],
  ])('%s (d0, %s vs pass): at most 3 consecutive vmove.turret and no vmove.wreck', async (id, side) => {
    const m = await play(id, side);
    expect(m.sides[side]!.turretRunMax).toBeLessThanOrEqual(3);
    expect(m.sides[side]!.wrecks).toBe(0);
    expect(m.capped).toBe(false);
  }, 120_000);

  // Vehicles that run out of MP in a hex a friend holds (a shared goal hex, a funnel before an exit) cannot end the MPh
  // there: only `vmove.wreck` would resolve it. Measured before the fix: 20 wrecks in lma-4 am (d0..d9), 1 in sk-s30 d1.
  it.each([
    ['lma-4', 'am', 'd0'],
    ['sk-s30', 'am', 'd1'],
  ])('%s (%s, %s): no friendly vehicles left sharing a hex, so no vmove.wreck', async (id, side, seed) => {
    const m = await play(id, side, {}, undefined, seed);
    expect(m.sides[side]!.wrecks).toBe(0);
    expect(m.capped).toBe(false);
  }, 120_000);

  it('never picks the actions the brief forbids', async () => {
    const seen = new Set<string>();
    await play('sk-s28', 'ge', {}, (ev) => {
      if (ev.side === 'ge') seen.add(ev.action.type);
    });
    for (const t of ['vmove.wreck', 'vmove.delay', 'vmove.bff', 'vmove.bffMg', 'vmove.ce']) expect(seen.has(t), t).toBe(false);
  }, 120_000);
});

describe('sk-s30 armour exits', () => {
  it('on the final state the am armour has exited for at least 6 VP, or am won', async () => {
    const sc = scenarioById('sk-s30')!;
    expect(attackerOf(sc)).toBe('am');
    const { engine, state } = newGame(sc, 'd0', { los: 'grid' });
    const m = await playMatch({ scenario: sc, seed: 'd0', bots: seat(sc, 'am', makeHeuristic2Bot(), passBot) });
    const end = finalState(engine, state, m.actions);
    expect(vehicleExitVp(engine.env(end), 'am') >= 6 || m.winner === 'am', `exit VP ${vehicleExitVp(engine.env(end), 'am')}, winner ${m.winner}`).toBe(true);
  }, 120_000);
});

describe('demo-armor moves vehicles', () => {
  // Needs the demo-armor vehicles not to be SUPPORT at every turn (roles.ts `pAfvSupportRange`): SUPPORT vehicles prep fire and
  // then cannot start a move.
  it('the am side starts at least one vehicle move', async () => {
    const m = await play('demo-armor', 'am');
    expect(m.sides['am']!.vmoveStarts).toBeGreaterThanOrEqual(1);
  }, 120_000);
});

describe('chooseVehicle on a real position', () => {
  /** The first am MPh decision of demo-armor with its turn plan. */
  async function setup(): Promise<{ ctx: H2Context; plan: TurnPlan; engine: Engine }> {
    const sc = scenarioById('demo-armor')!;
    const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.phase === 'MPh' && s.attacker === 'am' });
    const legal = engine.legalActions(state, 'am');
    const ctx: H2Context = {
      env: engine.env(state),
      view: state,
      side: 'am',
      legal,
      rand: () => 0.5,
      p: DEFAULT_PARAMS2,
      mem: newMemory(),
      init: { scenario: sc, side: 'am', engine, seed: 'd0' },
      hooks: {},
    };
    return { ctx, plan: buildTurnPlan(ctx), engine };
  }

  it('starts a RESERVE vehicle, leaves SUPPORT and HOLD vehicles alone', async () => {
    const { ctx, plan } = await setup();
    const starts = ctx.legal.filter((a) => a.type === 'vmove.start');
    expect(starts.length).toBeGreaterThan(0);
    const withRole = (role: 'support' | 'hold' | 'reserve' | 'maneuver'): TurnPlan => {
      const assignments = plan.assignments.map((a) => (a.stack.vehicle !== null ? { ...a, role } : a));
      return { ...plan, assignments, byUnit: new Map(assignments.flatMap((a) => a.stack.units.map((u) => [u, a] as const))) };
    };
    for (const role of ['support', 'hold'] as const) expect(chooseVehicle(ctx, withRole(role), ctx.legal), role).toBeNull();
    for (const role of ['reserve', 'maneuver'] as const) {
      const a = chooseVehicle(ctx, withRole(role), ctx.legal);
      expect(a?.type, role).toBe('vmove.start');
    }
  }, 120_000);

  it('returns null when no vehicle action is legal', async () => {
    const { ctx, plan } = await setup();
    const rest = ctx.legal.filter((a) => !a.type.startsWith('vmove.') && !a.type.startsWith('vehicle.'));
    expect(chooseVehicle(ctx, plan, rest)).toBeNull();
  }, 120_000);

  it('takes defMotion.done and the first acq.choose', async () => {
    const { ctx, plan } = await setup();
    const done = { type: 'defMotion.done', vehicle: 'x' } as unknown as Action;
    const turn = { type: 'defMotion.turn', vehicle: 'x', vca: 1 } as unknown as Action;
    expect(chooseVehicle(ctx, plan, [turn, done])).toBe(done);
    const acq1 = { type: 'acq.choose', gun: 'g', hex: 'h1' } as unknown as Action;
    const acq2 = { type: 'acq.choose', gun: 'g', hex: 'h2' } as unknown as Action;
    expect(chooseVehicle(ctx, plan, [acq1, acq2])).toBe(acq1);
  }, 120_000);
});

describe('afv standoff and restarts', () => {
  async function setup(): Promise<{ ctx: H2Context; plan: TurnPlan; engine: Engine; state: GameState }> {
    const sc = scenarioById('demo-armor')!;
    const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.phase === 'MPh' && s.attacker === 'am' });
    const ctx: H2Context = {
      env: engine.env(state),
      view: state,
      side: 'am',
      legal: engine.legalActions(state, 'am'),
      rand: () => 0.5,
      p: DEFAULT_PARAMS2,
      mem: newMemory(),
      init: { scenario: sc, side: 'am', engine, seed: 'd0' },
      hooks: {},
    };
    return { ctx, plan: buildTurnPlan(ctx), engine, state };
  }
  const asReserve = (plan: TurnPlan): TurnPlan => {
    const assignments = plan.assignments.map((a) => (a.stack.vehicle !== null ? { ...a, role: 'reserve' as const } : a));
    return { ...plan, assignments, byUnit: new Map(assignments.flatMap((a) => a.stack.units.map((u) => [u, a] as const))) };
  };

  it('a blocker in range and in LOS keeps a vehicle in standoff; one in range but out of LOS does not', async () => {
    const { ctx, plan } = await setup();
    const reserve = asReserve(plan);
    // Everything is "in range": each vehicle sees a blocker, so none starts.
    const near = { ...ctx, p: { ...DEFAULT_PARAMS2, pAfvSupportRange: 99 } };
    expect(chooseVehicle(near, reserve, ctx.legal)).toBeNull();
    // The same range, but the only blocker is a hex none of the vehicles has a LOS to: they are free to start.
    const map = statics(ctx.env).map;
    const vehicleHexes = plan.assignments.filter((a) => a.stack.vehicle !== null).map((a) => a.stack.hex);
    const hidden = [...map.hexes()].map((h) => h.id).find((h) => !vehicleHexes.includes(h) && vehicleHexes.every((v) => !ctx.env.query('los.trace', { from: v, to: h }, { clear: true, hindrance: 0, parts: [] }).clear));
    expect(hidden).toBeDefined();
    const blind: TurnPlan = { ...reserve, blockers: [hidden!] };
    expect(chooseVehicle(near, blind, ctx.legal)?.type).toBe('vmove.start');
  }, 120_000);

  it('restarts a vehicle stopped in a hex it may not end in at most MAX_RESTARTS times a turn, then gives the move up', async () => {
    const { ctx, plan, engine, state } = await setup();
    const v = plan.assignments.find((a) => a.stack.vehicle !== null)!.stack.vehicle!;
    const piece = state.pieces[v]!;
    const ms = {
      units: [v],
      started: [v],
      hex: (piece.loc as { hex: string }).hex,
      off: null,
      allowance: { [v]: 10 },
      spent: { [v]: 2 },
      hexesEntered: 1,
      vehicle: { started: false, stopped: true, sinceTurret: 0 },
    };
    const view: GameState = { ...state, ext: { ...state.ext, 'sk1.move': ms } };
    const start = { type: 'vmove.start', vehicle: v } as unknown as Action;
    const moveEnd = { type: 'move.end' } as unknown as Action;
    const c: H2Context = { ...ctx, env: engine.env(view), view, legal: [start, moveEnd] };
    for (let i = 0; i < MAX_RESTARTS; i++) expect(chooseVehicle(c, plan, c.legal), `restart ${i + 1}`).toBe(start);
    expect(chooseVehicle(c, plan, c.legal)).toBe(moveEnd);
    // `vmove.end` legal: the move simply ends, no counting.
    const end = { type: 'vmove.end' } as unknown as Action;
    expect(chooseVehicle({ ...c, mem: newMemory() }, plan, [start, end])).toBe(end);
  }, 120_000);
});

describe('vehicle.face', () => {
  /** The am PFPh of demo-armor with every am vehicle turned away from the enemy (hull and turret at hexspine 4). */
  async function turnedAway(): Promise<{ ctx: H2Context; plan: TurnPlan; vehicles: string[] }> {
    const sc = scenarioById('demo-armor')!;
    const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.phase === 'PFPh' && s.attacker === 'am' });
    const vehicles = vehiclesOf(engine, state, 'am').map((p) => p.id);
    const pieces = { ...state.pieces };
    for (const id of vehicles) pieces[id] = { ...pieces[id]!, tags: { ...pieces[id]!.tags, vca: 4, ca: 4 } };
    const view: GameState = { ...state, pieces };
    // The legal list of the rules, with the hexspines of the changed facing.
    const faces = vehicles.flatMap((v) => [0, 1, 2, 3, 5].flatMap((s) => [{ type: 'vehicle.face', vehicle: v, vca: s }, { type: 'vehicle.face', vehicle: v, tca: s }])) as unknown as Action[];
    const legal = [...engine.legalActions(state, 'am').filter((a) => a.type !== 'vehicle.face'), ...faces];
    const ctx: H2Context = {
      env: engine.env(view),
      view,
      side: 'am',
      legal,
      rand: () => 0.5,
      p: DEFAULT_PARAMS2,
      mem: newMemory(),
      init: { scenario: sc, side: 'am', engine, seed: 'd0' },
      hooks: {},
    };
    return { ctx, plan: buildTurnPlan(ctx), vehicles };
  }
  const withRole = (plan: TurnPlan, role: 'support' | 'maneuver'): TurnPlan => {
    const assignments = plan.assignments.map((a) => (a.stack.vehicle !== null ? { ...a, role } : a));
    return { ...plan, assignments, byUnit: new Map(assignments.flatMap((a) => a.stack.units.map((u) => [u, a] as const))) };
  };

  it('turns the turret toward the enemy for a vehicle that has nothing to fire, but not one that can still fire', async () => {
    const { ctx, plan, vehicles } = await turnedAway();
    const support = withRole(plan, 'support');
    // Fire is legal: a turn would end the fire of the vehicle in the phase.
    expect(chooseVehicle(ctx, support, ctx.legal)?.type).not.toBe('vehicle.face');
    const noFire = ctx.legal.filter((a) => !a.type.startsWith('fire'));
    const face = chooseVehicle(ctx, support, noFire);
    expect(face?.type).toBe('vehicle.face');
    expect(vehicles).toContain(face!.vehicle);
    // The enemy lies at hexspine 1 from the starting line: the turret comes round to it.
    expect(face!.tca).toBe(1);
    expect(noFire).toContainEqual(face);
    // A vehicle that is going to move does not turn in the Prep Fire Phase (a turn there forbids moving).
    expect(chooseVehicle(ctx, withRole(plan, 'maneuver'), noFire)).toBeNull();
  }, 120_000);
});

describe('params', () => {
  it('pMaxTurretChanges is a parameter with default 1', () => {
    expect(DEFAULT_PARAMS2.pMaxTurretChanges).toBe(1);
    expect(mergeParams2({ pMaxTurretChanges: 0 }).pMaxTurretChanges).toBe(0);
  });
});
