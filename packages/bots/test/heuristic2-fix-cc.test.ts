/**
 * [FIX-005] `fixCcAttack`: at a Close Combat declaration every own unit the rules allow to attack declares the attack, whatever
 * its role and whether the hex is a plan goal hex (flag 0: only MANEUVER units on goal hexes attack).
 * Position: lma-6 at the start of Turn 1's Advance Phase; one attacker squad and a second defender squad are put into the hex of the defender's first squad
 * (where a leader stands) and the engine is driven to the Close Combat declaration of the seat under test
 * (the other seat declares no attack first), so the legal `cc.declare` list is the engine's own. The plan roles are then set
 * explicitly (HOLD, MANEUVER, ...; goal hex or not), because the roles are what the fix is about.
 */
import { describe, expect, it } from 'vitest';
import { scenarioById } from '@asl/content';
import { declarationOptions, redactState, statics } from '@asl/rules';
import type { Action, Engine, GameState, HexId, PieceId, SideId } from '@asl/engine';
import { newMemory } from '../src/heuristic2/context';
import type { H2Context } from '../src/heuristic2/context';
import { chooseMove } from '../src/heuristic2/move';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import { buildTurnPlan } from '../src/heuristic2/plan';
import type { TurnPlan } from '../src/heuristic2/plan';
import type { Role } from '../src/heuristic2/roles';
import { advanceUntil } from './harness';

interface CcAttack {
  attackers: PieceId[];
  targets: PieceId[];
}
const attacksOf = (a: Action | null): CcAttack[] => (a?.attacks as CcAttack[] | undefined) ?? [];
const attackersOf = (a: Action | null): PieceId[] => attacksOf(a).flatMap((x) => x.attackers).sort();
const isEmpty = (a: Action): boolean => attacksOf(a).length === 0;

interface Position {
  engine: Engine;
  state: GameState;
  /** The side whose Close Combat declaration is pending (or, with `brokenDefenders: 'all'`, the defender, who is never asked). */
  side: SideId;
  hex: HexId;
  /** Personnel of `side` in the hex (squads and the leader), sorted; the units whose roles the tests set. */
  own: PieceId[];
  /** Personnel of `side` in the hex that are not broken. */
  fit: PieceId[];
}

/**
 * lma-6, Turn 1 APh, with an attacker squad moved into the defender's hex. `declarer` is the seat whose `ccDeclare` decision is
 * returned (the other seat declares no attack first). `broken`: how many of the defender's squads in the hex (the first ones)
 * are marked broken, or `'all'` of its personnel; then the defender is never asked (the rules declare no attack for it) and the
 * position is the attacker's own decision.
 */
async function ccPosition(opts: { declarer: 'attacker' | 'defender'; broken?: number | 'all' }): Promise<Position> {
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
  // The attacker's squads are still off the map on Turn 1; the defender's are on it.
  const attacker = sorted(att, ['squad'], false)[0]!;
  const [first, second] = sorted(def, ['squad'], true);
  const hex = (state.pieces[first!]!.loc as { kind: 'hex'; hex: HexId }).hex;
  const pieces: GameState['pieces'] = { ...state.pieces };
  for (const id of [attacker, second!]) pieces[id] = { ...pieces[id]!, loc: { kind: 'hex', hex } };
  const inHex = (side: SideId): PieceId[] =>
    Object.values(pieces)
      .filter((p) => p.side === side && p.loc.kind === 'hex' && p.loc.hex === hex && ['squad', 'leader'].includes(kindOf(p.id)))
      .map((p) => p.id)
      .sort();
  const defenders = inHex(def);
  const squads = defenders.filter((id) => kindOf(id) === 'squad');
  const brokenIds = opts.broken === 'all' ? defenders : squads.slice(0, opts.broken ?? 0);
  for (const d of brokenIds) pieces[d] = { ...pieces[d]!, tags: { ...pieces[d]!.tags, broken: true } };
  let s: GameState = { ...state, pieces };
  const submit = (action: Action): void => {
    const d = engine.currentDecision(s)!;
    s = engine.submit(s, { ...action, side: d.owner, decisionId: d.id } as Action).state;
  };
  submit({ type: 'endPhase' } as Action);
  const want: SideId = opts.declarer === 'defender' && opts.broken !== 'all' ? def : att;
  for (let guard = 0; guard < 20; guard++) {
    const d = engine.currentDecision(s);
    if (!d || (d.kind === 'ccDeclare' && d.owner === want)) break;
    const legal = engine.legalActions(s, d.owner);
    // Whatever else is asked (hex, arrange) takes its first option; the other seat's declaration declares no attack.
    submit(d.kind === 'ccDeclare' ? legal.find(isEmpty)! : legal[0]!);
  }
  const d = engine.currentDecision(s)!;
  expect([d.kind, d.owner]).toEqual(['ccDeclare', want]);
  const seat = opts.declarer === 'defender' ? def : att;
  const own = seat === def ? defenders : [attacker];
  return { engine, state: s, side: seat, hex, own, fit: own.filter((id) => !brokenIds.includes(id)) };
}

/**
 * What `chooseMove` does at the Close Combat declaration of `pos.side` when every unit of `pos.own` has role `role` and the hex
 * is (or is not) a plan goal hex, for `fixCcAttack` = `flag`; `legal` is the engine's list unless given.
 */
function decide(pos: Position, flag: 0 | 1, role: Role, goal: boolean, legalOverride?: Action[]): { action: Action | null; legal: Action[] } {
  const view = redactState(pos.engine, pos.state, pos.side);
  const legal = legalOverride ?? pos.engine.legalActions(pos.state, pos.side);
  const ctx: H2Context = {
    env: pos.engine.env(view),
    view,
    side: pos.side,
    legal,
    rand: () => 0,
    p: { ...DEFAULT_PARAMS2, fixCcAttack: flag },
    mem: newMemory(),
    init: { scenario: scenarioById('lma-6')!, side: pos.side, engine: pos.engine, seed: 'd0' },
    hooks: {},
  };
  const base = buildTurnPlan(ctx);
  const byUnit: TurnPlan['byUnit'] = new Map(base.byUnit);
  for (const u of pos.own) {
    const as = byUnit.get(u);
    expect(as, `the plan has an assignment for ${u}`).toBeDefined();
    byUnit.set(u, { ...as!, role });
  }
  const plan: TurnPlan = { ...base, byUnit, goalHexes: goal ? [pos.hex] : [] };
  return { action: chooseMove(ctx, plan, legal), legal };
}

/** The attackers of the one non-empty option the rules list (the group of every unit that may attack). */
function ruleGroup(legal: Action[]): PieceId[] {
  const attacking = legal.filter((a) => !isEmpty(a));
  expect(attacking.length, 'one attacking option').toBe(1);
  return attackersOf(attacking[0]!);
}

describe('[FIX-005] Close Combat attack', () => {
  it('[FIX-005] a HOLD unit of the defender in Close Combat attacks with the flag 1 and declares no attack with 0', async () => {
    const pos = await ccPosition({ declarer: 'defender' });
    const off = decide(pos, 0, 'hold', false);
    const on = decide(pos, 1, 'hold', false);
    expect(attacksOf(off.action)).toEqual([]);
    // Every unit the rules let attack (both squads and the leader) is among the attackers.
    expect(attackersOf(on.action)).toEqual(ruleGroup(on.legal));
    expect(attackersOf(on.action)).toEqual(pos.own);
    expect(on.legal).toContainEqual(on.action);
  });

  it('[FIX-005] the flag 1 attacks also on a plan goal hex and for SUPPORT and RESERVE units; the flag 0 never does for them', async () => {
    const pos = await ccPosition({ declarer: 'defender' });
    for (const role of ['hold', 'support', 'reserve'] as Role[]) {
      for (const goal of [true, false]) {
        expect(attacksOf(decide(pos, 0, role, goal).action), `flag 0, ${role}, goal=${goal}`).toEqual([]);
        expect(attackersOf(decide(pos, 1, role, goal).action), `flag 1, ${role}, goal=${goal}`).toEqual(pos.own);
      }
    }
  });

  it('[FIX-005] a broken unit may not attack: it is never among the attackers under either flag', async () => {
    const pos = await ccPosition({ declarer: 'defender', broken: 1 });
    const broken = pos.own.find((id) => !pos.fit.includes(id))!;
    expect(broken).toBeDefined();
    const off = decide(pos, 0, 'hold', false);
    const on = decide(pos, 1, 'hold', false);
    expect(attacksOf(off.action)).toEqual([]);
    expect(attackersOf(on.action)).not.toContain(broken);
    // The unbroken squad attacks (with whatever else the rules let join it).
    expect(attackersOf(on.action)).toEqual(ruleGroup(on.legal));
    expect(attackersOf(on.action).length).toBeGreaterThan(0);
  });

  it('[FIX-005] with every unit broken the rules offer no attack, and both flags declare none', async () => {
    const pos = await ccPosition({ declarer: 'defender', broken: 'all' });
    expect(declarationOptions(pos.engine.env(pos.state), pos.hex, pos.side)).toEqual([]);
    // The engine declares for such a side itself (it is never asked); a bot asked all the same still sees only the empty declaration.
    const only = [{ type: 'cc.declare', attacks: [], side: pos.side, decisionId: 'x' }] as Action[];
    for (const flag of [0, 1] as const) {
      for (const role of ['maneuver', 'hold'] as Role[]) {
        expect(attacksOf(decide(pos, flag, role, true, only).action), `flag ${flag}, ${role}`).toEqual([]);
      }
    }
  });

  it('[FIX-005] MANEUVER units on a goal hex attack identically under both flags (the existing behaviour)', async () => {
    const pos = await ccPosition({ declarer: 'defender' });
    const off = decide(pos, 0, 'maneuver', true);
    const on = decide(pos, 1, 'maneuver', true);
    expect(attackersOf(off.action)).toEqual(pos.own);
    expect(on.action).toEqual(off.action);
  });

  it('[FIX-005] attacker seat: MANEUVER on a goal hex is identical under both flags; off the goal hexes only the flag 1 attacks', async () => {
    const pos = await ccPosition({ declarer: 'attacker' });
    expect(attackersOf(decide(pos, 0, 'maneuver', true).action)).toEqual(pos.own);
    expect(decide(pos, 1, 'maneuver', true).action).toEqual(decide(pos, 0, 'maneuver', true).action);
    expect(attacksOf(decide(pos, 0, 'maneuver', false).action)).toEqual([]);
    expect(attackersOf(decide(pos, 1, 'maneuver', false).action)).toEqual(pos.own);
  });

  it('[FIX-005] the declared action is always one of the legal options, under every role, goal-hex and flag combination', async () => {
    for (const [declarer, broken] of [['defender', 0], ['defender', 1], ['attacker', 0]] as const) {
      const pos = await ccPosition({ declarer, broken });
      for (const role of ['maneuver', 'hold', 'support', 'reserve'] as Role[]) {
        for (const goal of [true, false]) {
          for (const flag of [0, 1] as const) {
            const r = decide(pos, flag, role, goal);
            expect(r.action, `${declarer} broken=${broken} ${role} goal=${goal} flag=${flag}`).not.toBeNull();
            expect(r.legal.map((a) => JSON.stringify(a))).toContain(JSON.stringify(r.action));
          }
        }
      }
    }
  });
});
