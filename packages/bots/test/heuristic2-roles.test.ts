import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { redactState, statics } from '@asl/rules';
import type { Action, GameState, HexId, SideId } from '@asl/engine';
import { makeHeuristic2Bot, passBot, randomBot } from '../src';
import type { BotRuntime } from '../src';
import { newMemory } from '../src/heuristic2/context';
import type { H2Context } from '../src/heuristic2/context';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import type { PathResult } from '../src/heuristic2/path';
import { buildTurnPlan } from '../src/heuristic2/plan';
import type { TurnPlan } from '../src/heuristic2/plan';
import { GATED_FIRE_TYPES, firingUnits, pfphGate } from '../src/heuristic2/policy';
import { assignRoles } from '../src/heuristic2/roles';
import type { Assignment, RoleInput, StackInfo } from '../src/heuristic2/roles';
import type { TurnBudget } from '../src/heuristic2/turns';
import { advanceUntil, attackerOf, playMatch } from './harness';

const P = DEFAULT_PARAMS2;

/** `bot` on `side`, `opp` on every other side. */
function seat(sc: { sides: { side: SideId }[] }, side: SideId, bot: BotRuntime, opp: BotRuntime): Record<SideId, BotRuntime> {
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === side ? bot : opp;
  return bots;
}

// ---------------------------------------------------------------------------------------------------------------------
// assignRoles on synthetic stacks and paths

function stack(key: string, o: Partial<StackInfo> = {}): StackInfo {
  return { key, units: [key], hex: `h${key}`, offboard: false, vehicle: null, mf: 4, fp: 4, broken: false, ...o };
}

function path(turnsNeeded: number, goal: HexId = 'G'): PathResult {
  return { reachable: true, goal, hexes: ['x', goal], mf: turnsNeeded * 4, cost: turnsNeeded * 4, turnsNeeded };
}

const UNREACHABLE: PathResult = { reachable: false, goal: null, hexes: [], mf: Infinity, cost: Infinity, turnsNeeded: Infinity };

const BUDGET: TurnBudget = { turn: 1, ownMphLeft: 5, lastOwnTurn: false, secretLength: false };

function input(stacks: StackInfo[], paths: Record<string, PathResult>, o: Partial<RoleInput> = {}): RoleInput {
  const ps = new Map(Object.entries(paths));
  const goalOf = new Map([...ps].filter(([, r]) => r.reachable).map(([k]) => [k, '0'] as [string, string]));
  return { stacks, paths: ps, goalOf, demand: 1, verb: 'control', heldGoalStacks: new Set(), blockerLos: new Map(), budget: BUDGET, ...o };
}

const roleOf = (as: Assignment[], key: string) => as.find((a) => a.stack.key === key)!.role;
const keysWith = (as: Assignment[], role: string) =>
  as
    .filter((a) => a.role === role)
    .map((a) => a.stack.key)
    .sort();

describe('assignRoles', () => {
  it('never makes a stack without a reachable path MANEUVER', () => {
    const stacks = [stack('a'), stack('b'), stack('c')];
    const as = assignRoles(input(stacks, { a: UNREACHABLE, b: path(2) }, { demand: 5 }), P);
    expect(roleOf(as, 'a')).not.toBe('maneuver');
    expect(roleOf(as, 'c')).not.toBe('maneuver');
    expect(roleOf(as, 'b')).toBe('maneuver');
    // All in, too.
    const allIn = assignRoles(input(stacks, { a: UNREACHABLE, b: path(1) }, { demand: 5, budget: { ...BUDGET, ownMphLeft: 1, lastOwnTurn: true } }), P);
    expect(keysWith(allIn, 'maneuver')).toEqual(['b']);
  });

  it('assigns ceil(demand × pManeuverSurplus) MANEUVER stacks, those with the fewest turnsNeeded', () => {
    const stacks = ['a', 'b', 'c', 'd', 'e'].map((k) => stack(k));
    const as = assignRoles(input(stacks, { a: path(3), b: path(1), c: path(4), d: path(0), e: path(2) }, { demand: 2 }), P);
    expect(Math.ceil(2 * P.pManeuverSurplus)).toBe(3);
    expect(keysWith(as, 'maneuver')).toEqual(['b', 'd', 'e']);
    for (const a of as.filter((x) => x.role === 'maneuver')) {
      expect(a.path?.reachable).toBe(true);
      expect(a.goalHex).toBe('G');
      expect(a.goalId).toBe('0');
    }
    expect(as.map((a) => a.stack.key)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('makes a broken stack RESERVE and a stack on a held goal HOLD', () => {
    const stacks = [stack('a', { broken: true }), stack('b'), stack('c')];
    const as = assignRoles(input(stacks, { a: path(0), b: path(1), c: path(0) }, { demand: 3, heldGoalStacks: new Set(['c']) }), P);
    expect(roleOf(as, 'a')).toBe('reserve');
    expect(roleOf(as, 'b')).toBe('maneuver');
    expect(roleOf(as, 'c')).toBe('hold');
    expect(as.find((x) => x.stack.key === 'c')!.goalHex).toBe('hc');
  });

  it('goes all in when ownMphLeft ≤ pAllInTurns: every stack with turnsNeeded ≤ 1 is MANEUVER', () => {
    const stacks = ['a', 'b', 'c', 'd', 'e', 'f'].map((k) => stack(k));
    const paths = { a: path(0), b: path(1), c: path(1), d: path(1), e: path(2), f: UNREACHABLE };
    const normal = assignRoles(input(stacks, paths, { demand: 1 }), P);
    expect(keysWith(normal, 'maneuver')).toHaveLength(2);
    const budget = { ...BUDGET, ownMphLeft: 1, lastOwnTurn: true };
    const as = assignRoles(input(stacks, paths, { demand: 1, budget }), P);
    for (const k of ['a', 'b', 'c', 'd']) expect(roleOf(as, k)).toBe('maneuver');
    expect(roleOf(as, 'e')).not.toBe('maneuver');
    expect(roleOf(as, 'f')).not.toBe('maneuver');
  });

  it('verb exit: a vehicle with equal turnsNeeded is ordered before infantry', () => {
    const stacks = [stack('a', { mf: 6 }), stack('b', { mf: 6 }), stack('v', { vehicle: 'v', mf: 4 })];
    const paths = { a: path(1), b: path(1), v: path(1) };
    const exit = assignRoles(input(stacks, paths, { demand: 1, verb: 'exit' }), P);
    expect(keysWith(exit, 'maneuver')).toEqual(['a', 'v']);
    // Other verbs: most MF first.
    const control = assignRoles(input(stacks, paths, { demand: 1, verb: 'control' }), P);
    expect(keysWith(control, 'maneuver')).toEqual(['a', 'b']);
  });

  it('verb afv: no vehicle is MANEUVER', () => {
    const stacks = [stack('a'), stack('v1', { vehicle: 'v1', mf: 12 }), stack('v2', { vehicle: 'v2', mf: 12 })];
    const paths = { a: path(1), v1: path(0), v2: path(0) };
    for (const budget of [BUDGET, { ...BUDGET, ownMphLeft: 1, lastOwnTurn: true }]) {
      const as = assignRoles(input(stacks, paths, { demand: 3, verb: 'afv', budget }), P);
      expect(roleOf(as, 'v1')).not.toBe('maneuver');
      expect(roleOf(as, 'v2')).not.toBe('maneuver');
      expect(roleOf(as, 'a')).toBe('maneuver');
    }
  });

  it('verb afv: a vehicle supports only a blocker within pAfvSupportRange, else it is RESERVE; other verbs are unchanged', () => {
    const stacks = [stack('a'), stack('near', { vehicle: 'near', hex: 'hn', mf: 12 }), stack('far', { vehicle: 'far', hex: 'hf', mf: 12 }), stack('inf', { hex: 'hi' })];
    const paths = { a: path(1) };
    const blockerLos = new Map<string, HexId[]>(['near', 'far', 'inf'].map((k) => [k, ['B']]));
    const range = P.pAfvSupportRange;
    const dist = (from: HexId): number => (from === 'hf' ? range + 1 : range);
    const afv = assignRoles(input(stacks, paths, { demand: 1, verb: 'afv', blockerLos, dist }), P);
    expect(roleOf(afv, 'near')).toBe('support');
    expect(roleOf(afv, 'far')).toBe('reserve');
    // An infantry stack is not subject to the range.
    expect(roleOf(afv, 'inf')).toBe('support');
    // The same far vehicle still supports under another verb, and with no distance function the rule is off.
    const control = assignRoles(input(stacks, paths, { demand: 1, verb: 'control', blockerLos, dist }), P);
    expect(roleOf(control, 'far')).toBe('support');
    expect(roleOf(assignRoles(input(stacks, paths, { demand: 1, verb: 'afv', blockerLos }), P), 'far')).toBe('support');
    // A larger range keeps it.
    expect(roleOf(assignRoles(input(stacks, paths, { demand: 1, verb: 'afv', blockerLos, dist }), { ...P, pAfvSupportRange: range + 1 }), 'far')).toBe('support');
  });

  it('keeps pMinSupportShare of the FP as SUPPORT when blockers are seen, MANEUVER staying ≥ demand', () => {
    // Three MANEUVER candidates see a blocker; the three others neither move nor see one (no support FP at first).
    const stacks = [
      stack('m1', { fp: 6, mf: 6 }),
      stack('m2', { fp: 8, mf: 4 }),
      stack('m3', { fp: 6, mf: 4 }),
      stack('r1', { fp: 2 }),
      stack('r2', { fp: 2 }),
      stack('r3', { fp: 2 }),
    ];
    const paths = { m1: path(1), m2: path(1), m3: path(1), r1: UNREACHABLE, r2: UNREACHABLE, r3: UNREACHABLE };
    const blockerLos = new Map([
      ['m1', ['E']],
      ['m2', ['E']],
      ['m3', ['E']],
    ]);
    const demand = 2;
    const as = assignRoles(input(stacks, paths, { demand, blockerLos }), P);
    const total = stacks.reduce((s, x) => s + x.fp, 0);
    const support = as.filter((a) => a.role === 'support').reduce((s, a) => s + a.stack.fp, 0);
    expect(support).toBeGreaterThanOrEqual(P.pMinSupportShare * total);
    expect(keysWith(as, 'maneuver').length).toBeGreaterThanOrEqual(demand);
    // Highest fp / mf first.
    expect(keysWith(as, 'support')).toEqual(['m2']);
    // Without blockers nothing is converted.
    expect(keysWith(assignRoles(input(stacks, paths, { demand }), P), 'maneuver')).toEqual(['m1', 'm2', 'm3']);
  });

  it('makes the rest RESERVE, following the goal hex of the nearest MANEUVER stack', () => {
    const stacks = [stack('a', { hex: 'A' }), stack('b', { hex: 'B' }), stack('r', { hex: 'R' })];
    const paths = { a: path(0, 'GA'), b: path(1, 'GB'), r: UNREACHABLE };
    const dist = (x: HexId, y: HexId) => Math.abs(x.charCodeAt(0) - y.charCodeAt(0));
    const as = assignRoles(input(stacks, paths, { demand: 1, dist }), P);
    const r = as.find((x) => x.stack.key === 'r')!;
    expect(r.role).toBe('reserve');
    expect(r.goalHex).toBe('GB');
    expect(r.path).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Plans in real games

/** Units (not SW, guns or wrecks) of `side` on the map in `view`. */
function onMapUnits(view: GameState, side: SideId, engine: { env(s: GameState): { statics: unknown } }): string[] {
  const counters = statics(engine.env(view)).counters;
  return Object.values(view.pieces)
    .filter((p) => p.side === side && p.loc.kind === 'hex' && p.tags['wreck'] !== true)
    .filter((p) => ['squad', 'hs', 'crew', 'leader', 'vehicle'].includes(counters[p.defId]?.kind ?? ''))
    .map((p) => p.id)
    .sort();
}

/** The first plan of `side` with H2 on `side` vs `opp`, and the bot's first MPh decision. */
async function firstPlan(id: string, side: SideId, opp: BotRuntime, stepCap = 400) {
  const sc = scenarioById(id)!;
  let plan: TurnPlan | undefined;
  let mph: { view: GameState; legal: Action[] } | undefined;
  const bot = makeHeuristic2Bot({}, { onPlan: (pl) => (plan ??= pl) });
  await playMatch({
    scenario: sc,
    seed: 'd0',
    bots: seat(sc, side, bot, opp),
    stepCap,
    onDecision: (ev) => {
      if (ev.side === side && ev.view.phase === 'MPh' && ev.view.attacker === side) mph ??= { view: ev.view, legal: ev.legal };
    },
  });
  return { sc, plan: plan!, mph };
}

describe('turn plan', () => {
  it('sk-s17: the first br plan sends at least half of the on-map units to maneuver, on reachable paths', async () => {
    const sc = scenarioById('sk-s17')!;
    const br = attackerOf(sc);
    expect(br).toBe('br');
    let plan: TurnPlan | undefined;
    let view: GameState | undefined;
    const bot = makeHeuristic2Bot({}, { onPlan: (pl) => (plan ??= pl) });
    await playMatch({
      scenario: sc,
      seed: 'd0',
      bots: seat(sc, br, bot, passBot),
      stepCap: 400,
      onDecision: (ev) => {
        // The first br decision after the plan exists in br's own turn (the setup decisions come before any unit is on
        // the map).
        if (ev.side === br && ev.view.attacker === br && (ev.view.phase === 'PFPh' || ev.view.phase === 'MPh')) view ??= ev.view;
      },
    });
    expect(view).toBeDefined();
    expect(plan!.key).toBe(`${view!.turn}|br`);
    expect(plan).toBeDefined();
    expect(plan!.key.endsWith('|br')).toBe(true);
    expect(plan!.tree.offensive).toBe(true);
    expect(plan!.posture).toBeNull();
    const { engine } = newGame(sc, 'd0', { los: 'grid' });
    const units = onMapUnits(view!, br, engine);
    expect(units.length).toBeGreaterThan(0);
    const maneuver = plan!.assignments.filter((a) => a.role === 'maneuver');
    const inManeuver = units.filter((u) => plan!.byUnit.get(u)?.role === 'maneuver');
    expect(inManeuver.length).toBeGreaterThanOrEqual(0.5 * units.length);
    expect(maneuver.length).toBeGreaterThan(0);
    for (const a of maneuver) {
      expect(a.path?.reachable).toBe(true);
      expect(a.goalHex).toBe(a.path!.goal);
    }
  }, 120_000);

  it('PFPh gate: no br Prep Fire includes a MANEUVER or RESERVE unit (sk-s17, through Turn 3)', async () => {
    const sc = scenarioById('sk-s17')!;
    const br = attackerOf(sc);
    const { engine } = newGame(sc, 'd0', { los: 'grid' });
    let current: TurnPlan | undefined;
    let pfphFires = 0;
    let pfphDecisions = 0;
    /** PFPh decisions whose legal actions held a fire the gate bars (the gate is exercised). */
    let gated = 0;
    const bot = makeHeuristic2Bot({}, { onPlan: (pl) => (current = pl) });
    await playMatch({
      scenario: sc,
      seed: 'd0',
      bots: seat(sc, br, bot, passBot),
      onDecision: (ev) => {
        if (ev.view.turn > 3 || ev.side !== br || ev.view.phase !== 'PFPh' || ev.view.attacker !== br) return;
        pfphDecisions++;
        expect(current!.key).toBe(`${ev.view.turn}|br`);
        const env = engine.env(ev.view);
        const barred = (a: Action) =>
          (a.type === 'fire' || a.type === 'fire.ordnance') &&
          firingUnits(env, a).some((u) => {
            const role = current!.byUnit.get(u)?.role;
            return role !== 'support' && role !== 'hold';
          });
        if (ev.legal.some(barred)) gated++;
        if (ev.action.type !== 'fire' && ev.action.type !== 'fire.ordnance') return;
        pfphFires++;
        for (const u of firingUnits(env, ev.action)) {
          const role = current!.byUnit.get(u)?.role;
          expect(role === 'support' || role === 'hold').toBe(true);
        }
      },
    });
    expect(pfphDecisions).toBeGreaterThan(0);
    expect(gated).toBeGreaterThan(0);
    expect(pfphFires).toBeGreaterThanOrEqual(0);
  }, 120_000);

  it('demo-armor: the am MPh offers a move and the first am plan (verb afv) has no vehicle in MANEUVER', async () => {
    const { plan, mph } = await firstPlan('demo-armor', 'am', passBot);
    expect(mph).toBeDefined();
    expect(mph!.legal.some((a) => a.type === 'move.start' || a.type === 'vmove.start')).toBe(true);
    expect(plan.active.leaves.map((l) => l.verb)).toContain('afv');
    expect(plan.assignments.filter((a) => a.role === 'maneuver' && a.stack.vehicle !== null)).toEqual([]);
    expect(plan.assignments.some((a) => a.stack.vehicle !== null)).toBe(true);
  }, 120_000);

  it('lma-2 (HIP): with no visible enemy the first am plan has MANEUVER stacks and no blockers', async () => {
    // lma-2 hides only its HIP defender; its other German units stand in the open at turn 1. The "no visible enemy"
    // view is therefore the real am view at its first MPh with the visible enemy map units removed.
    const sc = scenarioById('lma-2')!;
    const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.phase === 'MPh' && s.attacker === 'am' });
    const full = redactState(engine, state, 'am');
    const view: GameState = { ...full, pieces: Object.fromEntries(Object.entries(full.pieces).filter(([, p]) => !(p.side !== 'am' && p.loc.kind === 'hex'))) };
    const ctx: H2Context = {
      env: engine.env(view),
      view,
      side: 'am',
      legal: [],
      rand: () => 0.5,
      p: P,
      mem: newMemory(),
      init: { scenario: sc, side: 'am', engine, seed: 'd0' },
      hooks: {},
    };
    const plan = buildTurnPlan(ctx);
    expect(plan.tree.offensive).toBe(true);
    expect(plan.assignments.filter((a) => a.role === 'maneuver').length).toBeGreaterThanOrEqual(1);
    expect(plan.blockers).toEqual([]);
    // The real game (visible defenders): the am stacks get their entry hexes only in the MPh, after the first plan
    // (built in the RPh, with no stack yet), so the plan is rebuilt then and sends stacks forward.
    const plans: TurnPlan[] = [];
    await playMatch({
      scenario: sc,
      seed: 'd0',
      bots: seat(sc, 'am', makeHeuristic2Bot({}, { onPlan: (pl) => plans.push(pl) }), passBot),
      stepCap: 200,
    });
    const withStacks = plans.find((pl) => pl.assignments.length > 0)!;
    expect(withStacks.key).toBe('1|am');
    expect(withStacks.assignments.filter((a) => a.role === 'maneuver').length).toBeGreaterThanOrEqual(1);
  }, 120_000);

  it('sk-s8 defender: the first ge plan is not offensive, posture exit, every stack HOLD', async () => {
    const sc = scenarioById('sk-s8')!;
    expect(attackerOf(sc)).toBe('am');
    const { plan } = await firstPlan('sk-s8', 'ge', passBot);
    expect(plan.tree.offensive).toBe(false);
    // Task 9: the attacker must exit, so the defender blocks (defend.ts); every stack is still HOLD.
    expect(plan.posture).toBe('exit');
    expect(plan.opponent.offensive).toBe(true);
    expect(plan.assignments.every((a) => a.role === 'hold')).toBe(true);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// Smoke

describe('Prep Fire gate (synthetic)', () => {
  // A MANEUVER stack (squad M with leader L) and a SUPPORT stack (squad S holding the MG `S.mg`).
  const env = {
    state: {
      pieces: {
        M: { id: 'M', loc: { kind: 'hex', hex: 'a' } },
        L: { id: 'L', loc: { kind: 'hex', hex: 'a' } },
        S: { id: 'S', loc: { kind: 'hex', hex: 'b' } },
        'S.mg': { id: 'S.mg', loc: { kind: 'held', by: 'S' } },
        G: { id: 'G', loc: { kind: 'hex', hex: 'b' } },
      },
    },
  } as never;
  const maneuver: Assignment = { stack: stack('L,M', { units: ['L', 'M'], hex: 'a' }), role: 'maneuver', goalId: '0', goalHex: 'g', path: path(1) };
  const support: Assignment = { stack: stack('G,S', { units: ['G', 'S'], hex: 'b' }), role: 'support', goalId: null, goalHex: null, path: null };
  const plan = { byUnit: new Map([['M', maneuver], ['L', maneuver], ['S', support], ['G', support]]) } as unknown as TurnPlan;
  const act = (type: string, body: Record<string, unknown>) => ({ type, ...body }) as unknown as Action;

  it('counts firers, SW holders and directing leaders as firing units', () => {
    expect(firingUnits(env, act('fire', { decl: { units: [], sw: ['S.mg'], target: 'x', directors: ['L'] } }))).toEqual(['L', 'S']);
    expect(firingUnits(env, act('fire', { decl: { units: ['S'], sw: [], target: 'x', director: 'L' } }))).toEqual(['L', 'S']);
    expect(firingUnits(env, act('fire.ordnance', { shot: { weapon: 'S.mg', target: 'x', director: 'L' } }))).toEqual(['L', 'S']);
    expect(firingUnits(env, act('fire.ordnance', { shot: { weapon: 'G', target: 'x' } }))).toEqual(['G']);
    expect(firingUnits(env, act('fire.pf', { pf: { unit: 'S', target: 'x', director: 'L' } }))).toEqual(['L', 'S']);
    expect(firingUnits(env, act('fire.kindle', { loc: 'x', attempts: [{ unit: 'S', director: 'L' }, { unit: 'G' }] }))).toEqual(['G', 'L', 'S']);
    expect(firingUnits(env, act('fire.extinguish', { loc: 'x', flame: 1, units: ['S'], director: 'L' }))).toEqual(['L', 'S']);
    expect(firingUnits(env, act('move.start', { units: ['M'] }))).toEqual([]);
  });

  it('bars a fire directed by a MANEUVER leader and every gated type with a MANEUVER unit', () => {
    const directed = act('fire', { decl: { units: ['S'], sw: [], target: 'x', directors: ['L'] } });
    const alone = act('fire', { decl: { units: ['S'], sw: ['S.mg'], target: 'x' } });
    const ordnance = act('fire.ordnance', { shot: { weapon: 'G', target: 'x' } });
    const barred = [
      directed,
      act('fire.ordnance', { shot: { weapon: 'G', target: 'x', director: 'L' } }),
      act('fire.pf', { pf: { unit: 'M', target: 'x' } }),
      act('fire.kindle', { loc: 'x', attempts: [{ unit: 'M' }] }),
      act('fire.extinguish', { loc: 'x', flame: 1, units: ['M'] }),
    ];
    const other = [act('move.start', { units: ['M'] }), act('endPhase', {})];
    expect(pfphGate(env, plan, [alone, ordnance, ...barred, ...other])).toEqual([alone, ordnance, ...other]);
    expect([...GATED_FIRE_TYPES].sort()).toEqual(['fire', 'fire.extinguish', 'fire.kindle', 'fire.ordnance', 'fire.pf']);
  });
});

describe('heuristic2 with the turn plan', () => {
  it.each(['sk-s7', 'sk-s30'])('plays legal games on %s against random, both seatings', async (id) => {
    const sc = scenarioById(id)!;
    for (const side of sc.sides.map((s) => s.side)) {
      const m = await playMatch({ scenario: sc, seed: 'd0', bots: seat(sc, side, makeHeuristic2Bot(), randomBot) });
      expect(m.capped).toBe(false);
    }
  }, 120_000);
});
