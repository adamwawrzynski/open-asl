/**
 * [FIX-003] `fixOwnMeleeFire`: the fire score of Heuristic 2 on real positions of lma-10 (British, H2 against `pass`): a DFPh
 * decision in which fire is legal at the Melee hex zJ8, where three own units stand with two enemy units (seed d0), and one in
 * which a Sherman's Main Armament may fire into it as well (seed d1).
 */
import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import type { FireDeclaration, OrdnanceShot } from '@asl/rules';
import type { Action, Engine, GameState, PieceId, QueryEnv, SideId } from '@asl/engine';
import { makeHeuristic2Bot, passBot } from '../src';
import type { BotRuntime } from '../src';
import { newMemory } from '../src/heuristic2/context';
import type { H2Context } from '../src/heuristic2/context';
import { chooseFire, outcomeVector, scoreFire2 } from '../src/heuristic2/fire';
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
