/**
 * [FIX-003] `fixOwnMeleeFire` and [FIX-004] `fixSmallArmsVsVehicles`: the fire score of Heuristic 2 on real positions.
 *  - lma-10 (British, seed d0): a DFPh decision in which fire is legal at the Melee hex zJ8, where three own units stand with
 *    two enemy units (and, in seed d1, a Sherman's Main Armament may fire into it as well).
 *  - lma-4 (Americans, seed d0): the German SdKfz 234 (PSW 234, one armoured vehicle, Buttoned Up) alone in hex uF3, fired on by
 *    two rifle squads in the AFPh, by the Cromwell's machine guns and by ordnance in the PFPh.
 */
import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { statics } from '@asl/rules';
import { attackFp, iftColumn, withoutSecrets } from '@asl/rules';
import { attackFor } from '../src/heuristic/fireScore';
import type { FireDeclaration, OrdnanceShot } from '@asl/rules';
import type { Action, Engine, GameState, PieceId, QueryEnv, SideId } from '@asl/engine';
import { makeHeuristic2Bot, passBot } from '../src';
import type { BotRuntime } from '../src';
import { newMemory } from '../src/heuristic2/context';
import type { H2Context } from '../src/heuristic2/context';
import { chooseFire, iftOutcome, outcomeVector, scoreFire2 } from '../src/heuristic2/fire';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import type { Heuristic2Params } from '../src/heuristic2/params';
import type { TurnPlan } from '../src/heuristic2/plan';
import { attackerOf, playMatch } from './harness';
import type { DecisionEvent } from './harness';

interface Pos {
  engine: Engine;
  view: GameState;
  legal: Action[];
  plan: TurnPlan;
  side: SideId;
  scenarioId: string;
}

/** The first decision of the scenario's attacker (Heuristic 2 against `pass`) that `want` accepts, with the plan current then. */
async function capture(scenarioId: string, seed: string, want: (ev: DecisionEvent, env: QueryEnv) => boolean): Promise<Pos> {
  const { engine } = newGame(scenarioById(scenarioId)!, seed, { los: 'grid' });
  const sc = scenarioById(scenarioId)!;
  const side = attackerOf(sc);
  let current: TurnPlan | undefined;
  let found: Omit<Pos, 'engine' | 'side' | 'scenarioId'> | undefined;
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === side ? makeHeuristic2Bot({}, { onPlan: (pl) => (current = pl) }) : passBot;
  await playMatch({
    scenario: sc,
    seed,
    bots,
    stepCap: 1000,
    onDecision: (ev) => {
      if (!found && ev.side === side && want(ev, engine.env(ev.view))) found = { view: ev.view, legal: ev.legal, plan: current! };
    },
  });
  expect(found, `${scenarioId} ${seed}: no decision matched`).toBeDefined();
  return { engine, side, scenarioId, ...found! };
}

const ctxOf = (pos: Pos, over: Partial<Heuristic2Params>): H2Context => ({
  env: pos.engine.env(pos.view),
  view: pos.view,
  side: pos.side,
  legal: pos.legal,
  rand: () => 0.5,
  p: { ...DEFAULT_PARAMS2, ...over },
  mem: newMemory(),
  init: { scenario: scenarioById(pos.scenarioId)!, side: pos.side, engine: pos.engine, seed: 'd0' },
  hooks: {},
});

const score = (pos: Pos, over: Partial<Heuristic2Params>, a: Action, view: GameState = pos.view): number => {
  const ctx = { ...ctxOf(pos, over), view, env: pos.engine.env(view) };
  return scoreFire2(ctx, pos.plan, a)!;
};

const isFire = (a: Action) => a.type === 'fire' || a.type === 'defFire';
const declOf = (a: Action) => a.decl as FireDeclaration;
const shotOf = (a: Action) => a.shot as OrdnanceShot;
const without = (view: GameState, ids: PieceId[]): GameState => ({ ...view, pieces: Object.fromEntries(Object.entries(view.pieces).filter(([id]) => !ids.includes(id))) });
const piecesAt = (view: GameState, hex: string): PieceId[] => Object.values(view.pieces).filter((p) => p.loc.kind === 'hex' && p.loc.hex === hex).map((p) => p.id);

const OFF = { fixOwnMeleeFire: 0, fixSmallArmsVsVehicles: 0 };
const MELEE = { fixOwnMeleeFire: 1, fixSmallArmsVsVehicles: 0 };
const ARMOUR = { fixOwnMeleeFire: 0, fixSmallArmsVsVehicles: 1 };
const BOTH = { fixOwnMeleeFire: 1, fixSmallArmsVsVehicles: 1 };

// ---------------------------------------------------------------------------------------------------------------- FIX-003

const MELEE_HEX = 'zJ8';

/** Own units stand in the Melee hex of the decision. */
const ownInMelee = (ev: DecisionEvent): boolean => ev.view.hexMarkers[MELEE_HEX]?.['melee'] === true && piecesAt(ev.view, MELEE_HEX).some((id) => ev.view.pieces[id]!.side === ev.side);

/** lma-10 d0: the first DFPh decision with an infantry fire at the Melee hex zJ8 (three own units, two enemy units there). */
const meleeInfantry = () => capture('lma-10', 'd0', (ev) => ownInMelee(ev) && ev.legal.some((a) => isFire(a) && declOf(a).target === MELEE_HEX));
/** lma-10 d1: the first decision in which the Sherman's Main Armament may fire at zJ8. */
const meleeOrdnance = () => capture('lma-10', 'd1', (ev) => ownInMelee(ev) && ev.legal.some((a) => a.type.endsWith('.ordnance') && shotOf(a).target === MELEE_HEX));

describe('[FIX-003] fire into a Melee hex that holds own units', () => {
  it('[FIX-003] the Location holds own and enemy personnel, and the own units break more easily than the enemy', async () => {
    const pos = await meleeInfantry();
    const here = piecesAt(pos.view, MELEE_HEX).map((id) => pos.view.pieces[id]!);
    expect(here.filter((p) => p.side === pos.side)).toHaveLength(3);
    expect(here.filter((p) => p.side !== pos.side)).toHaveLength(2);
    expect(pos.view.hexMarkers[MELEE_HEX]?.['melee']).toBe(true);
  }, 120_000);

  it('[FIX-003] only own units gain: with the flag 1 the score is below that of the same attack without own units, with 0 it is above it', async () => {
    const pos = await meleeInfantry();
    const own = piecesAt(pos.view, MELEE_HEX).filter((id) => pos.view.pieces[id]!.side === pos.side);
    const alone = without(pos.view, own);
    const fires = pos.legal.filter((a) => isFire(a) && declOf(a).target === MELEE_HEX);
    expect(fires.length).toBeGreaterThan(0);
    let checked = 0;
    for (const a of fires) {
      const enemyOnly = score(pos, OFF, a, alone);
      if (!(enemyOnly > 0)) continue;
      checked++;
      expect(score(pos, OFF, a), 'flag 0 counts a break of an own unit as a gain').toBeGreaterThan(enemyOnly);
      expect(score(pos, MELEE, a), 'flag 1 takes the expected own loss off').toBeLessThan(enemyOnly);
      expect(score(pos, MELEE, a)).toBeLessThan(score(pos, OFF, a));
    }
    expect(checked).toBeGreaterThan(0);
  }, 120_000);

  it('[FIX-003] a fire whose value is only the breaking of own units is not chosen: flag 0 takes it, flag 1 does not', async () => {
    const pos = await meleeInfantry();
    const legal = pos.legal.filter((a) => isFire(a) && declOf(a).target === MELEE_HEX);
    expect(chooseFire(ctxOf(pos, OFF), pos.plan, legal)).not.toBeNull();
    for (const a of legal) expect(score(pos, MELEE, a)).toBeLessThan(DEFAULT_PARAMS2.fireEndBelow);
    expect(chooseFire(ctxOf(pos, MELEE), pos.plan, legal)).toBeNull();
  }, 120_000);

  it('[FIX-003] the target set of the outcome no longer holds the own units: flag 1 gives the outcome of the enemy units alone', async () => {
    const pos = await meleeInfantry();
    const own = piecesAt(pos.view, MELEE_HEX).filter((id) => pos.view.pieces[id]!.side === pos.side);
    const alone = without(pos.view, own);
    const a = pos.legal.find((x) => isFire(x) && declOf(x).target === MELEE_HEX && score(pos, OFF, x, alone) > 0)!;
    const p1 = { ...DEFAULT_PARAMS2, ...MELEE };
    const p0 = { ...DEFAULT_PARAMS2, ...OFF };
    const withOwn1 = outcomeVector(pos.engine.env(pos.view), pos.side, a.type as 'fire' | 'defFire', declOf(a), p1);
    const enemyOnly0 = outcomeVector(pos.engine.env(alone), pos.side, a.type as 'fire' | 'defFire', declOf(a), p0);
    expect(withOwn1).toEqual(enemyOnly0);
  }, 120_000);

  it('[FIX-003] a Location holding only enemy units scores identically under both flag values (every legal fire of the decision without own units there)', async () => {
    const pos = await meleeInfantry();
    // The own units of every Melee hex leave (the position has three Melee hexes with own units), so no fire of the decision has any.
    const inMeleeHex = (id: PieceId) => {
      const p = pos.view.pieces[id]!;
      return p.side === pos.side && p.loc.kind === 'hex' && pos.view.hexMarkers[p.loc.hex]?.['melee'] === true;
    };
    const alone = without(pos.view, Object.keys(pos.view.pieces).filter(inMeleeHex));
    let compared = 0;
    for (const a of pos.legal) {
      if (!isFire(a) && !a.type.endsWith('.ordnance')) continue;
      expect(score(pos, MELEE, a, alone)).toBe(score(pos, OFF, a, alone));
      compared++;
      // In the real position a fire at a hex without own units is unchanged as well.
      const target = isFire(a) ? declOf(a).target : shotOf(a).target;
      if (piecesAt(pos.view, target).some((id) => pos.view.pieces[id]!.side === pos.side)) continue;
      expect(score(pos, MELEE, a)).toBe(score(pos, OFF, a));
    }
    expect(compared).toBeGreaterThan(1);
  }, 120_000);

  it('[FIX-003] ordnance into the same hex hits the own units too: flag 1 is below flag 0 and below the same shot without own units, which both flags score alike', async () => {
    const pos = await meleeOrdnance();
    const own = piecesAt(pos.view, MELEE_HEX).filter((id) => pos.view.pieces[id]!.side === pos.side);
    const alone = without(pos.view, own);
    const shots = pos.legal.filter((a) => a.type.endsWith('.ordnance') && shotOf(a).target === MELEE_HEX);
    let checked = 0;
    for (const a of shots) {
      const enemyOnly = score(pos, OFF, a, alone);
      expect(score(pos, MELEE, a, alone)).toBe(enemyOnly);
      if (!(enemyOnly > 0) || shotOf(a).targetType === 'ATT') continue;
      checked++;
      expect(score(pos, MELEE, a)).toBeLessThan(enemyOnly);
    }
    expect(checked).toBeGreaterThan(0);
  }, 120_000);

  it('[FIX-003] only that flag changes the score: the small-arms flag leaves every Melee fire of the position as it was', async () => {
    const pos = await meleeInfantry();
    for (const a of pos.legal) {
      if (!isFire(a) && !a.type.endsWith('.ordnance')) continue;
      expect(score(pos, ARMOUR, a)).toBe(score(pos, OFF, a));
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------- FIX-004

const VEHICLE_HEX = 'uF3';

const vehicleOf = (pos: Pos, view: GameState = pos.view): PieceId => piecesAt(view, VEHICLE_HEX).find((id) => view.pieces[id]!.side !== pos.side)!;
/**
 * lma-4 d0, AFPh: the first decision in which rifle squads (an infantry `fire`) at the hex that holds only the PSW 234 have a
 * sighted firer, so that flag 0 gives the fire a positive outcome (the earlier ones have no clear line of sight).
 */
const rifleAtVehicle = () =>
  capture('lma-4', 'd0', (ev, env) =>
    ev.legal.some((a) => {
      if (!isFire(a) || declOf(a).target !== VEHICLE_HEX || declOf(a).units.length < 3) return false;
      const o = outcomeVector(env, ev.side, a.type as 'fire' | 'defFire', declOf(a), DEFAULT_PARAMS2);
      return o.brk + o.pin + o.elim > 0;
    }),
  );
const isRifle = (a: Action) => isFire(a) && declOf(a).target === VEHICLE_HEX && declOf(a).units.length >= 3;
/** lma-4 d0, PFPh: the Cromwell's ordnance at the same hex (its machine guns have no sighted line to it there). */
const gunsAtVehicle = () => capture('lma-4', 'd0', (ev) => ev.view.phase === 'PFPh' && ev.legal.some((a) => a.type.endsWith('.ordnance') && shotOf(a).target === VEHICLE_HEX));
const isMg = (a: Action) => isFire(a) && declOf(a).target === VEHICLE_HEX && declOf(a).units.length === 0 && declOf(a).sw.length > 0;
/** lma-4 d0: the first decision in which vehicle machine guns have a sighted line to the PSW 234, so that flag 0 gives their fire a positive outcome. */
const mgAtVehicle = () =>
  capture('lma-4', 'd0', (ev, env) =>
    ev.legal.some((a) => {
      if (!isMg(a)) return false;
      const o = outcomeVector(env, ev.side, a.type as 'fire' | 'defFire', declOf(a), DEFAULT_PARAMS2);
      return o.brk + o.pin + o.elim > 0;
    }),
  );

const withTag = (view: GameState, id: PieceId, tag: string, v: boolean): GameState => ({ ...view, pieces: { ...view.pieces, [id]: { ...view.pieces[id]!, tags: { ...view.pieces[id]!.tags, [tag]: v } } } });

describe('[FIX-004] small arms against vehicles', () => {
  it('[FIX-004] the position: a lone Buttoned Up armoured vehicle in the hex, rifle squads firing', async () => {
    const pos = await rifleAtVehicle();
    const there = piecesAt(pos.view, VEHICLE_HEX).map((id) => pos.view.pieces[id]!);
    expect(there).toHaveLength(1);
    expect(there[0]!.tags['ce']).toBeUndefined();
  }, 120_000);

  it('[FIX-004] rifle fire at an armoured vehicle: flag 1 scores 0 and gives no outcome, flag 0 scores like a fire at a morale-7 unit', async () => {
    const pos = await rifleAtVehicle();
    const fires = pos.legal.filter((a) => isRifle(a));
    for (const a of fires) {
      expect(score(pos, OFF, a), 'flag 0: a fire at a morale-7 unit').toBeGreaterThan(0);
      expect(score(pos, ARMOUR, a)).toBe(0);
      const o = outcomeVector(pos.engine.env(pos.view), pos.side, a.type as 'fire' | 'defFire', declOf(a), { ...DEFAULT_PARAMS2, ...ARMOUR });
      expect(o).toEqual({ elim: 0, brk: 0, pin: 0 });
    }
  }, 120_000);

  it('[FIX-004] flag 0 reads the vehicle as a unit of morale pStandInMorale (the old score), flag 1 reads no outcome whatever pStandInMorale is', async () => {
    const pos = await rifleAtVehicle();
    const a = pos.legal.find((x) => isRifle(x))!;
    const o0 = outcomeVector(pos.engine.env(pos.view), pos.side, a.type as 'fire' | 'defFire', declOf(a), { ...DEFAULT_PARAMS2, ...OFF });
    expect(o0.brk + o0.pin + o0.elim).toBeGreaterThan(0);
    // A vehicle has no morale: flag 0 reads `pStandInMorale`, so changing it changes the old score (and only the old one).
    const o5 = outcomeVector(pos.engine.env(pos.view), pos.side, a.type as 'fire' | 'defFire', declOf(a), { ...DEFAULT_PARAMS2, ...OFF, pStandInMorale: 5 });
    expect(o5.brk).toBeGreaterThan(o0.brk);
    const flag1 = { ...DEFAULT_PARAMS2, ...ARMOUR };
    expect(outcomeVector(pos.engine.env(pos.view), pos.side, a.type as 'fire' | 'defFire', declOf(a), { ...flag1, pStandInMorale: 5 })).toEqual({ elim: 0, brk: 0, pin: 0 });
  }, 120_000);

  it('[FIX-004] a Crew Exposed vehicle can be hurt by small arms: it keeps its old score under both flag values', async () => {
    const pos = await rifleAtVehicle();
    const ce = withTag(pos.view, vehicleOf(pos), 'ce', true);
    const a = pos.legal.find((x) => isRifle(x))!;
    expect(score(pos, ARMOUR, a, ce)).toBe(score(pos, OFF, a, ce));
    expect(score(pos, ARMOUR, a, ce)).toBeGreaterThan(0);
  }, 120_000);

  it('[FIX-004] a flamethrower predesignating the vehicle is a To Kill attack: it keeps its old score', async () => {
    const pos = await rifleAtVehicle();
    const a = pos.legal.find((x) => isRifle(x))!;
    const decl: FireDeclaration = { ...declOf(a), vsVehicle: vehicleOf(pos) };
    const env = pos.engine.env(pos.view);
    const t = a.type as 'fire' | 'defFire';
    expect(outcomeVector(env, pos.side, t, decl, { ...DEFAULT_PARAMS2, ...ARMOUR })).toEqual(outcomeVector(env, pos.side, t, decl, { ...DEFAULT_PARAMS2, ...OFF }));
  }, 120_000);

  it('[FIX-004] a hex that holds the vehicle and an enemy squad: only the vehicle drops out, the squad scores as it would alone', async () => {
    const pos = await rifleAtVehicle();
    const veh = vehicleOf(pos);
    const a = pos.legal.find((x) => isRifle(x))!;
    // No German infantry is in sight in this position: one of the idle American squads changes sides and joins the vehicle.
    const counters = statics(pos.engine.env(pos.view)).counters;
    const idle = Object.values(pos.view.pieces).find((p) => p.side === pos.side && p.loc.kind === 'hex' && counters[p.defId]?.kind === 'squad' && !declOf(a).units.includes(p.id) && p.loc.hex !== VEHICLE_HEX)!;
    expect(idle).toBeDefined();
    const enemySquad = { ...idle, side: 'ge', loc: { kind: 'hex' as const, hex: VEHICLE_HEX } };
    const mixed: GameState = { ...pos.view, pieces: { ...pos.view.pieces, [idle.id]: enemySquad } };
    const squadOnly = without(mixed, [veh]);
    const t = a.type as 'fire' | 'defFire';
    const o = (view: GameState, over: object) => outcomeVector(pos.engine.env(view), pos.side, t, declOf(a), { ...DEFAULT_PARAMS2, ...over });
    // Flag 1: the outcome is the squad's alone, worked out here from the attack by hand (column, DRM, the squad's morale).
    const env = pos.engine.env(mixed);
    const at = attackFor(env, pos.side, t, declOf(a));
    const drm = withoutSecrets(env.explain('fire.drm', { attack: at }, 0)).value + env.query('fire.unitDrm', { attack: at, unit: idle.id }, 0);
    const morale = (counters[idle.defId] as { morale: number }).morale;
    expect(o(mixed, ARMOUR)).toEqual(iftOutcome(env, iftColumn(env, attackFp(env, at)), drm, morale));
    expect(o(mixed, ARMOUR).brk).toBeGreaterThan(0);
    // Flag 0: the vehicle is averaged in as a morale-7 unit.
    expect(o(mixed, OFF)).not.toEqual(o(mixed, ARMOUR));
  }, 120_000);

  it('[FIX-004] vehicle machine guns are small arms too: flag 1 scores their fire at the Buttoned Up vehicle 0, flag 0 does not', async () => {
    const pos = await mgAtVehicle();
    const mgs = pos.legal.filter(isMg);
    expect(mgs.length).toBeGreaterThan(0);
    const env = pos.engine.env(pos.view);
    let sighted = 0;
    for (const a of mgs) {
      const t = a.type as 'fire' | 'defFire';
      const old = outcomeVector(env, pos.side, t, declOf(a), { ...DEFAULT_PARAMS2, ...OFF });
      expect(outcomeVector(env, pos.side, t, declOf(a), { ...DEFAULT_PARAMS2, ...ARMOUR })).toEqual({ elim: 0, brk: 0, pin: 0 });
      if (old.brk + old.pin + old.elim === 0) continue;
      sighted++;
      expect(score(pos, ARMOUR, a), 'flag 1 drops what flag 0 reads as a fire at a morale-7 unit').toBeLessThan(score(pos, OFF, a));
    }
    expect(sighted).toBeGreaterThan(0);
  }, 120_000);

  it('[FIX-004] ordnance at the same hex scores identically under both flag values', async () => {
    const pos = await gunsAtVehicle();
    const shots = pos.legal.filter((a) => a.type.endsWith('.ordnance') && shotOf(a).target === VEHICLE_HEX);
    expect(shots.length).toBeGreaterThan(0);
    for (const a of shots) {
      expect(score(pos, OFF, a)).toBeGreaterThan(0);
      expect(score(pos, ARMOUR, a)).toBe(score(pos, OFF, a));
      expect(score(pos, BOTH, a)).toBe(score(pos, OFF, a));
    }
  }, 120_000);

  it('[FIX-004] only that flag changes the score: the Melee flag leaves every fire at the vehicle as it was', async () => {
    const pos = await rifleAtVehicle();
    for (const a of pos.legal) {
      if (!isFire(a) && !a.type.endsWith('.ordnance')) continue;
      expect(score(pos, MELEE, a)).toBe(score(pos, OFF, a));
    }
  }, 120_000);
});
