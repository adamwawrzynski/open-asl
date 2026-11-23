/**
 * [FIX-007] One flag at a time. For each of the six gated fixes a real position on which exactly that flag changes the bot's
 * decision (the position of the task's own test file) and three claims about it:
 *  1. only the flag F at 1 changes the decision against all six flags at 0;
 *  2. only any one of the OTHER five flags at 1 leaves the decision identical to all-flags-0, so no code path of another fix is taken;
 *  3. all flags 0 is the decision of the default parameter set (`DEFAULT_PARAMS2`, `mergeParams2()`, the registered `heuristic2` bot).
 * The decision kinds, by flag:
 *  - fixVehicleInTarget: the plan's goal hexes of the infantry stacks (lma-4, a Cromwell alone in the Control target uH7);
 *  - fixLosFp: the plan (goal hexes, roles, goal hexes of the stacks) of the Italian attacker (sk-s31, Turn 1 MPh, a `losFp` leaf);
 *  - fixOwnMeleeFire: `chooseFire` over the legal fires at the Melee hex zJ8 that holds own units (lma-10, seed d0);
 *  - fixSmallArmsVsVehicles: `chooseFire` over the legal rifle fires at the lone Buttoned Up PSW 234 in uF3 (lma-4, seed d0);
 *  - fixCcAttack: `chooseMove` at the Close Combat declaration of a HOLD unit of the defender (lma-6, Turn 1 APh);
 *  - fixClearPosture: the defender's posture, goal hexes and assignments against a `clear` leaf (lma-6, Turn 3 RPh).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { redactState, statics } from '@asl/rules';
import type { FireDeclaration } from '@asl/rules';
import type { Action, Engine, GameState, HexId, PieceId, QueryEnv, SideId } from '@asl/engine';
import { DEFAULT_PARAMS2, heuristic2Bot, makeHeuristic2Bot, mergeParams2, passBot } from '../src';
import type { BotRuntime, Heuristic2Params } from '../src';
import { newMemory } from '../src/heuristic2/context';
import type { H2Context } from '../src/heuristic2/context';
import { defendAssignments } from '../src/heuristic2/defend';
import { chooseFire, outcomeVector } from '../src/heuristic2/fire';
import { chooseMove, goalsOf, sceneOf } from '../src/heuristic2/move';
import { buildTurnPlan } from '../src/heuristic2/plan';
import type { TurnPlan } from '../src/heuristic2/plan';
import type { Role } from '../src/heuristic2/roles';
import { ownStacks } from '../src/heuristic2/roles';
import { buildThreatMap, enemyStacks } from '../src/heuristic2/threat';
import { turnBudget } from '../src/heuristic2/turns';
import { buildGoalTree } from '../src/heuristic2/vc';
import { advanceUntil, attackerOf, playMatch } from './harness';
import type { DecisionEvent } from './harness';

const FIX_FLAGS = ['fixVehicleInTarget', 'fixLosFp', 'fixOwnMeleeFire', 'fixSmallArmsVsVehicles', 'fixCcAttack', 'fixClearPosture'] as const;
type FixFlag = (typeof FIX_FLAGS)[number];

/** Every flag explicitly 0. */
const ALL_OFF: Pick<Heuristic2Params, FixFlag> = { fixVehicleInTarget: 0, fixLosFp: 0, fixOwnMeleeFire: 0, fixSmallArmsVsVehicles: 0, fixCcAttack: 0, fixClearPosture: 0 };
/** The default parameters with every flag 0 except `flag`, when given (`null`: all of them 0). */
const only = (flag: FixFlag | null): Heuristic2Params => ({ ...DEFAULT_PARAMS2, ...ALL_OFF, ...(flag === null ? {} : { [flag]: 1 }) });

/** A decision of the bot on a fixed position for the given parameters, as comparable text. */
type Decide = (p: Heuristic2Params) => string;

// ------------------------------------------------------------------------------------------------------------- positions

/** fixVehicleInTarget: lma-4, am Turn 1 MPh, a tank alone in the target hex uH7; the goal hexes of the infantry stacks outside it. */
async function vehicleInTarget(): Promise<Decide> {
  const TARGET: HexId = 'uH7';
  const sc = scenarioById('lma-4')!;
  const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.phase === 'MPh' && s.attacker === 'am' && s.turn === 1 });
  const counters = statics(engine.env(state)).counters;
  const tank = Object.values(state.pieces)
    .filter((p) => p.side === 'am' && p.loc.kind === 'hex')
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .find((p) => counters[p.defId]?.kind === 'vehicle')!;
  const s: GameState = { ...state, pieces: { ...state.pieces, [tank.id]: { ...tank, loc: { kind: 'hex', hex: TARGET } } } };
  const view = redactState(engine, s, 'am');
  return (p) => {
    const ctx: H2Context = { env: engine.env(view), view, side: 'am', legal: engine.legalActions(s, 'am'), rand: () => 0, p, mem: newMemory(), init: { scenario: sc, side: 'am', engine, seed: 'd0' }, hooks: {} };
    const plan = buildTurnPlan(ctx);
    const infantry = plan.assignments.filter((a) => a.stack.vehicle === null && a.stack.hex !== TARGET && a.goalId !== null);
    expect(infantry.length).toBeGreaterThan(0);
    const goals = new Set<HexId>();
    for (const a of infantry) for (const h of goalsOf(ctx, plan, { ...a, role: 'maneuver' }, sceneOf(ctx))) goals.add(h);
    return JSON.stringify([...goals].sort());
  };
}

/** fixLosFp: sk-s31, Turn 1 MPh of the Italian attacker; the plan. */
async function losFp(): Promise<Decide> {
  const SIDE: SideId = 'it';
  const sc = scenarioById('sk-s31')!;
  const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.phase === 'MPh' && s.turn === 1 });
  const view = redactState(engine, state, SIDE);
  return (p) => {
    const ctx: H2Context = { env: engine.env(view), view, side: SIDE, legal: engine.legalActions(state, SIDE), rand: () => 0, p, mem: newMemory(), init: { scenario: sc, side: SIDE, engine, seed: 'd0' }, hooks: {} };
    const plan = buildTurnPlan(ctx);
    return JSON.stringify({ chosen: plan.active.chosen, goalHexes: plan.goalHexes, blockers: plan.blockers, assignments: plan.assignments.map((a) => [a.stack.key, a.role, a.goalId, a.goalHex]) });
  };
}

interface FirePos {
  engine: Engine;
  view: GameState;
  legal: Action[];
  plan: TurnPlan;
  side: SideId;
  scenarioId: string;
}

/** The first decision of the scenario's attacker (Heuristic 2 against `pass`) that `want` accepts, with the plan current then. */
async function capture(scenarioId: string, seed: string, want: (ev: DecisionEvent, env: QueryEnv) => boolean): Promise<FirePos> {
  const { engine } = newGame(scenarioById(scenarioId)!, seed, { los: 'grid' });
  const sc = scenarioById(scenarioId)!;
  const side = attackerOf(sc);
  let current: TurnPlan | undefined;
  let found: Pick<FirePos, 'view' | 'legal' | 'plan'> | undefined;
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

const isFire = (a: Action) => a.type === 'fire' || a.type === 'defFire';
const declOf = (a: Action) => a.decl as FireDeclaration;
const piecesAt = (view: GameState, hex: string): PieceId[] => Object.values(view.pieces).filter((p) => p.loc.kind === 'hex' && p.loc.hex === hex).map((p) => p.id);

const fireCtx = (pos: FirePos, p: Heuristic2Params): H2Context => ({
  env: pos.engine.env(pos.view),
  view: pos.view,
  side: pos.side,
  legal: pos.legal,
  rand: () => 0.5,
  p,
  mem: newMemory(),
  init: { scenario: scenarioById(pos.scenarioId)!, side: pos.side, engine: pos.engine, seed: 'd0' },
  hooks: {},
});

/** fixOwnMeleeFire: lma-10 d0, the first decision with a fire at the Melee hex zJ8 that holds own units; `chooseFire` over those fires. */
async function ownMeleeFire(): Promise<Decide> {
  const MELEE_HEX = 'zJ8';
  const pos = await capture('lma-10', 'd0', (ev) => ev.view.hexMarkers[MELEE_HEX]?.['melee'] === true && piecesAt(ev.view, MELEE_HEX).some((id) => ev.view.pieces[id]!.side === ev.side) && ev.legal.some((a) => isFire(a) && declOf(a).target === MELEE_HEX));
  const legal = pos.legal.filter((a) => isFire(a) && declOf(a).target === MELEE_HEX);
  return (p) => JSON.stringify(chooseFire(fireCtx(pos, p), pos.plan, legal));
}

/** fixSmallArmsVsVehicles: lma-4 d0, rifle squads in sight of the lone Buttoned Up PSW 234 in uF3; `chooseFire` over those fires. */
async function smallArmsVsVehicle(): Promise<Decide> {
  const VEHICLE_HEX = 'uF3';
  const isRifle = (a: Action) => isFire(a) && declOf(a).target === VEHICLE_HEX && declOf(a).units.length >= 3;
  const pos = await capture('lma-4', 'd0', (ev, env) =>
    ev.legal.some((a) => {
      if (!isRifle(a)) return false;
      const o = outcomeVector(env, ev.side, a.type as 'fire' | 'defFire', declOf(a), DEFAULT_PARAMS2);
      return o.brk + o.pin + o.elim > 0;
    }),
  );
  const legal = pos.legal.filter(isRifle);
  return (p) => JSON.stringify(chooseFire(fireCtx(pos, p), pos.plan, legal));
}

/** fixCcAttack: lma-6 Turn 1 APh, an attacker squad and a second defender squad in the hex of the defender's first squad; the defender declares. */
async function ccAttack(): Promise<Decide> {
  const sc = scenarioById('lma-6')!;
  const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.phase === 'APh' && s.turn === 1 });
  const counters = statics(engine.env(state)).counters;
  const att = state.attacker;
  const def = state.sides.find((s) => s !== att)!;
  const kindOf = (id: PieceId): string => counters[state.pieces[id]!.defId]?.kind ?? '';
  const sorted = (side: SideId, kinds: string[], onMap: boolean): PieceId[] =>
    Object.values(state.pieces)
      .filter((p) => p.side === side && kinds.includes(kindOf(p.id)) && (onMap ? p.loc.kind === 'hex' : p.loc.kind !== 'eliminated'))
      .map((p) => p.id)
      .sort();
  const attacker = sorted(att, ['squad'], false)[0]!;
  const [first, second] = sorted(def, ['squad'], true);
  const hex = (state.pieces[first!]!.loc as { kind: 'hex'; hex: HexId }).hex;
  const pieces: GameState['pieces'] = { ...state.pieces };
  for (const id of [attacker, second!]) pieces[id] = { ...pieces[id]!, loc: { kind: 'hex', hex } };
  let s: GameState = { ...state, pieces };
  const isEmpty = (a: Action): boolean => ((a.attacks as unknown[] | undefined) ?? []).length === 0;
  const submit = (action: Action): void => {
    const d = engine.currentDecision(s)!;
    s = engine.submit(s, { ...action, side: d.owner, decisionId: d.id } as Action).state;
  };
  submit({ type: 'endPhase' } as Action);
  for (let guard = 0; guard < 20; guard++) {
    const d = engine.currentDecision(s);
    if (!d || (d.kind === 'ccDeclare' && d.owner === def)) break;
    const legal = engine.legalActions(s, d.owner);
    submit(d.kind === 'ccDeclare' ? legal.find(isEmpty)! : legal[0]!);
  }
  const d = engine.currentDecision(s)!;
  expect([d.kind, d.owner]).toEqual(['ccDeclare', def]);
  const own = Object.values(s.pieces)
    .filter((p) => p.side === def && p.loc.kind === 'hex' && p.loc.hex === hex && ['squad', 'leader'].includes(kindOf(p.id)))
    .map((p) => p.id)
    .sort();
  const view = redactState(engine, s, def);
  const legal = engine.legalActions(s, def);
  return (p) => {
    const ctx: H2Context = { env: engine.env(view), view, side: def, legal, rand: () => 0, p, mem: newMemory(), init: { scenario: sc, side: def, engine, seed: 'd0' }, hooks: {} };
    const base = buildTurnPlan(ctx);
    const byUnit: TurnPlan['byUnit'] = new Map(base.byUnit);
    for (const u of own) byUnit.set(u, { ...byUnit.get(u)!, role: 'hold' as Role });
    const plan: TurnPlan = { ...base, byUnit, goalHexes: [] };
    return JSON.stringify(chooseMove(ctx, plan, legal));
  };
}

/** fixClearPosture: lma-6 Turn 3 RPh (Heuristic 2 on both seats), the German defender against the attacker's `clear` leaf. */
async function clearPosture(): Promise<Decide> {
  const sc = scenarioById('lma-6')!;
  const att = attackerOf(sc);
  const def = sc.sides.map((s) => s.side).find((s) => s !== att)!;
  const bots = Object.fromEntries(sc.sides.map((s) => [s.side, heuristic2Bot]));
  const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.turn === 3 && s.phase === 'RPh', bots });
  const env = engine.env(redactState(engine, state, def));
  return (p) => {
    const r = defendAssignments(env, def, ownStacks(env, def), buildGoalTree(env, att), buildThreatMap(env, def, p, enemyStacks(env, def, p)), turnBudget(env, def, p), p);
    return JSON.stringify({ posture: r.posture, goalHexes: r.goalHexes, extraPenalty: r.extraPenalty, assignments: r.assignments.map((a) => [a.stack.key, a.role, a.goalId, a.goalHex, a.path === null ? null : a.path.hexes]) });
  };
}

// ----------------------------------------------------------------------------------------------------------------- matrix

const CASES: Record<FixFlag, () => Promise<Decide>> = {
  fixVehicleInTarget: vehicleInTarget,
  fixLosFp: losFp,
  fixOwnMeleeFire: ownMeleeFire,
  fixSmallArmsVsVehicles: smallArmsVsVehicle,
  fixCcAttack: ccAttack,
  fixClearPosture: clearPosture,
};

describe('[FIX-007] one flag at a time: exactly that flag changes the decision of its position', () => {
  for (const flag of FIX_FLAGS) {
    describe(`[FIX-007] ${flag}`, () => {
      let decide: Decide;
      beforeAll(async () => {
        decide = await CASES[flag]();
      }, 240_000);

      it(`[FIX-007] ${flag} at 1 alone changes the decision against all flags at 0`, () => {
        expect(decide(only(flag))).not.toBe(decide(only(null)));
      });

      it.each(FIX_FLAGS.filter((f) => f !== flag))(`[FIX-007] ${flag} position: %s at 1 alone leaves the decision as with all flags at 0`, (other) => {
        expect(decide(only(other))).toBe(decide(only(null)));
      });

      it(`[FIX-007] ${flag} position: all flags at 0 is the decision of the default parameter set and of the registered heuristic2`, () => {
        const off = decide(only(null));
        expect(decide(DEFAULT_PARAMS2)).toBe(off);
        expect(decide(mergeParams2())).toBe(off);
        expect(decide(heuristic2Bot.describe().params as unknown as Heuristic2Params)).toBe(off);
      });
    });
  }
});

describe('[FIX-007] the flags are independent parameters of the merge', () => {
  it.each(FIX_FLAGS)('[FIX-007] mergeParams2({%s: 1}) sets that key and no other', (flag) => {
    const base = mergeParams2();
    const merged = mergeParams2({ [flag]: 1 });
    const changed = Object.keys(merged).filter((k) => (merged as unknown as Record<string, unknown>)[k] !== (base as unknown as Record<string, unknown>)[k]);
    expect(changed).toEqual([flag]);
    expect(merged[flag]).toBe(1);
  });

  it('[FIX-007] all six flags at 1 at once merge to exactly the six keys', () => {
    const merged = mergeParams2(Object.fromEntries(FIX_FLAGS.map((f) => [f, 1])));
    expect(Object.keys(merged)).toHaveLength(47);
    for (const f of FIX_FLAGS) expect(merged[f], f).toBe(1);
    expect(Object.keys(merged).filter((k) => (merged as unknown as Record<string, unknown>)[k] !== (DEFAULT_PARAMS2 as unknown as Record<string, unknown>)[k]).sort()).toEqual([...FIX_FLAGS].sort());
  });
});
