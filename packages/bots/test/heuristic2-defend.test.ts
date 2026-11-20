import { describe, expect, it } from 'vitest';
import { scenarioById } from '@asl/content';
import { hexOfLoc, redactState } from '@asl/rules';
import type { GameState, HexId, PieceId, SideId } from '@asl/engine';
import type { ScenarioDef } from '@asl/rules';
import { heuristic2Bot, passBot, randomBot } from '../src';
import type { BotRuntime } from '../src';
import { newMemory } from '../src/heuristic2/context';
import type { H2Context } from '../src/heuristic2/context';
import { counterattackers, defenderPosture, defendAssignments, planCounterattack } from '../src/heuristic2/defend';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import { buildTurnPlan } from '../src/heuristic2/plan';
import { ownStacks } from '../src/heuristic2/roles';
import type { StackInfo } from '../src/heuristic2/roles';
import { buildThreatMap } from '../src/heuristic2/threat';
import type { TurnBudget } from '../src/heuristic2/turns';
import { turnBudget, vetoPenalty } from '../src/heuristic2/turns';
import { buildGoalTree, selectActive } from '../src/heuristic2/vc';
import type { Goal, GoalTree } from '../src/heuristic2/vc';
import { advanceUntil, attackerOf, playMatch } from './harness';

const P = DEFAULT_PARAMS2;

/** `bot` on `side`, `opp` on every other side. */
function seat(sc: { sides: { side: SideId }[] }, side: SideId, bot: BotRuntime, opp: BotRuntime): Record<SideId, BotRuntime> {
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === side ? bot : opp;
  return bots;
}

const defenderOf = (sc: ScenarioDef): SideId => sc.sides.map((s) => s.side).find((s) => s !== attackerOf(sc))!;

/** A decision context of `side` on its redacted view of `state`. */
function ctxOf(sc: ScenarioDef, engine: Parameters<typeof redactState>[0], state: GameState, side: SideId): H2Context {
  const view = redactState(engine, state, side);
  return {
    env: engine.env(view),
    view,
    side,
    legal: engine.legalActions(state, side),
    rand: () => 0,
    p: P,
    mem: newMemory(),
    init: { scenario: sc, side, engine, seed: 'd0' },
    hooks: {},
  };
}

/** The defender's view at the first Rally / Prep Fire Phase of the game (pass bots up to there). */
async function defenderStart(id: string) {
  const sc = scenarioById(id)!;
  const def = defenderOf(sc);
  const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.turn === 1 && (s.phase === 'RPh' || s.phase === 'PFPh') });
  return { sc, def, att: attackerOf(sc), engine, state, ctx: ctxOf(sc, engine, state, def) };
}

// ---------------------------------------------------------------------------------------------------------------------
// defenderPosture

describe('defenderPosture from the attacker tree at the start', () => {
  it.each([
    ['sk-s8', 'exit'],
    ['sk-s18', 'hold'],
    ['sk-s17', 'hold'],
    ['lma-6', 'clear'],
    ['lma-7', 'clear'],
    ['demo-armor', 'clear'],
  ])('%s -> %s', async (id, posture) => {
    const { att, ctx } = await defenderStart(id);
    expect(defenderPosture(buildGoalTree(ctx.env, att))).toBe(posture);
  }, 120_000);
});

/** A synthetic attacker goal (`side` 'x'). */
function goal(id: string, verb: Goal['verb'], children: Goal[] = [], achieved = false): Goal {
  return { id, vcKind: verb, verb, side: 'x', achieved, immediate: false, current: 0, required: null, progress: 0, targets: [], children };
}
const treeOf = (...roots: Goal[]): GoalTree => ({ side: 'x', offensive: roots.length > 0, roots, vetoes: [] });

describe('defenderPosture once the attacker goal is achieved', () => {
  // Reversible goals the defender can still undo before the end of the game: it keeps defending.
  it.each(['control', 'presence', 'together', 'vpTally'] as const)('an achieved %s leaf stays `hold`', (verb) => {
    expect(defenderPosture(treeOf(goal('g', verb, [], true)))).toBe('hold');
    expect(defenderPosture(treeOf(goal('g', verb, [], false)))).toBe('hold');
  });

  it('an achieved reversible leaf under all / any stays `hold` (the veto is no leaf)', () => {
    expect(defenderPosture(treeOf(goal('r', 'all', [goal('v', 'veto'), goal('a', 'any', [goal('c', 'control', [], true), goal('k', 'clear')])])))).toBe('hold');
  });

  it('an achieved `clear` leaf is still `clear`', () => {
    expect(defenderPosture(treeOf(goal('g', 'clear', [], true)))).toBe('clear');
  });

  // An exit cannot be undone: an achieved exit goal leaves nothing to hold (as before).
  it('an achieved exit leaf is not `exit`, and leaves nothing to hold: `clear`', () => {
    expect(defenderPosture(treeOf(goal('g', 'exit', [], true)))).toBe('clear');
    expect(defenderPosture(treeOf(goal('g', 'exit', [], false)))).toBe('exit');
  });

  // Only the reversible verbs are read once achieved; every other achieved leaf is dropped as before the change.
  it.each(['exit', 'guns', 'killCvp', 'afv', 'losFp', 'fallback'] as const)('an achieved %s leaf is dropped: the same leaves and posture as without the option', (verb) => {
    const t = treeOf(goal('g', verb, [], true));
    expect(selectActive(t, () => 1, new Set(), 0, true).leaves).toEqual([]);
    expect(selectActive(t, () => 1, new Set(), 0, true)).toEqual(selectActive(t, () => 1, new Set(), 0));
    expect(defenderPosture(t)).toBe('clear');
  });

  it.each(['control', 'presence', 'together', 'vpTally', 'clear'] as const)('an achieved %s leaf is kept by keepAchieved only', (verb) => {
    const t = treeOf(goal('g', verb, [], true));
    expect(selectActive(t, () => 1, new Set(), 0).leaves).toEqual([]);
    expect(selectActive(t, () => 1, new Set(), 0, true).leaves.map((l) => l.id)).toEqual(['g']);
  });

  it.each(['guns', 'killCvp'] as const)('an achieved %s leaf gives no goal hexes: defendAssignments is `clear` with none, as before', async (verb) => {
    const { att, def, ctx } = await defenderStart('sk-s7');
    const opponent: GoalTree = { ...treeOf({ ...goal('g', verb, [], true), targets: [{ id: 't', hexes: ['zH3'], owner: null, units: [], value: 0 }] }), side: att };
    const stacks = ownStacks(ctx.env, def);
    const r = defendAssignments(ctx.env, def, stacks, opponent, buildThreatMap(ctx.env, def, P), turnBudget(ctx.env, def, P), P);
    expect(r.posture).toBe('clear');
    expect(r.goalHexes).toEqual([]);
    expect(r.extraPenalty).toBe(P.wPreserve);
    for (const a of r.assignments) expect(a.goalHex).toBe(a.stack.hex);
  }, 120_000);

  it('a tree with vetoes only is still `clear`', () => {
    expect(defenderPosture(treeOf(goal('r', 'all', [goal('v', 'veto')])))).toBe('clear');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// counterattackers (synthetic)

function stack(key: string, hex: HexId): StackInfo {
  return { key, units: [key], hex, offboard: false, vehicle: null, mf: 4, fp: 4, broken: false };
}

const BUDGET: TurnBudget = { turn: 2, ownMphLeft: 3, lastOwnTurn: false, secretLength: false };
/** Distances from the lost hex `L` by the hex name `dN` (N hexes away). */
const dist = (a: HexId, b: HexId): number => {
  const n = (h: HexId): number => (h === 'L' ? 0 : Number(h.slice(1)));
  return Math.abs(n(a) - n(b));
};

describe('counterattackers', () => {
  const reserves = [stack('b', 'd5'), stack('a', 'd3')];

  it('none below pCounterattackRatio', () => {
    expect(counterattackers(['L'], reserves, () => 1.0, dist, BUDGET, P).size).toBe(0);
  });

  it('none without an own Movement Phase left', () => {
    expect(counterattackers(['L'], reserves, () => 2.0, dist, { ...BUDGET, ownMphLeft: 0 }, P).size).toBe(0);
  });

  it('the nearest reserve stack at ratio 2.0', () => {
    const m = counterattackers(['L'], reserves, () => 2.0, dist, BUDGET, P);
    expect([...m.entries()]).toEqual([['a', 'L']]);
  });

  it('one stack per lost hex, each stack used once, ties by key', () => {
    const m = counterattackers(['L', 'd4'], [stack('c', 'd3'), stack('a', 'd3'), stack('b', 'd9')], () => 2.0, dist, BUDGET, P);
    expect([...m.entries()].sort()).toEqual([
      ['a', 'L'],
      ['c', 'd4'],
    ]);
  });
});

describe('planCounterattack: the ratio is that of the stack actually sent', () => {
  const s4 = { ...stack('a', 'd2'), fp: 4 };
  const s8 = { ...stack('b', 'd3'), fp: 8 };
  /** Distance as the reach cost; a stack at `d9` cannot reach this turn. */
  const reach = (s: StackInfo, hex: HexId): number => (s.hex === 'd9' ? Infinity : dist(s.hex, hex));

  it('no counterattack when only the aggregate reaching FP is enough', () => {
    // Aggregate 12 / 5 = 2.4 >= 1.5, but the nearest reaching stack (fp 4) alone: 0.8.
    expect(planCounterattack(['L'], [s8, s4], reach, () => 5, BUDGET, P).size).toBe(0);
  });

  it('sends the nearest reaching stack when it is strong enough alone', () => {
    const near8 = { ...stack('b', 'd1'), fp: 8 };
    // 8 / 5 = 1.6 >= 1.5.
    expect([...planCounterattack(['L'], [near8, s4], reach, () => 5, BUDGET, P).entries()]).toEqual([['b', 'L']]);
  });

  it('a stack that cannot reach this turn is never the one sent (nor counted)', () => {
    const far = { ...stack('z', 'd9'), fp: 20 };
    expect(planCounterattack(['L'], [far], reach, () => 5, BUDGET, P).size).toBe(0);
    expect(planCounterattack(['L'], [far], reach, () => 0, BUDGET, P).size).toBe(0);
  });

  it('an empty lost hex is retaken by the nearest reaching stack; a stack ordered for one hex is not counted for the next', () => {
    const far8 = { ...stack('b', 'd6'), fp: 8 };
    // L is empty: s4 (d2, nearest) is sent. d1 (foe 5): s4 is nearest but already ordered, so the ratio is that of s8:
    // 8 / 5 = 1.6 >= 1.5. Without the consumption the ratio would be s4's 4 / 5 = 0.8 and d1 would get no order.
    const m = planCounterattack(['L', 'd1'], [s4, far8], reach, (h) => (h === 'L' ? 0 : 5), BUDGET, P);
    expect([...m.entries()].sort()).toEqual([
      ['a', 'L'],
      ['b', 'd1'],
    ]);
  });

  it('two stacks in one hex: the one that reaches only in more than one turn is never sent', () => {
    // `counterattackers` sees hexes: both stacks of d2 have the same distance (the cheaper reach), so the key tie-break
    // picks `a`, which cannot reach this turn. It must not be sent.
    const slow = { ...stack('a', 'd2'), fp: 20 };
    const quick = { ...stack('b', 'd2'), fp: 20 };
    const reachOne = (s: StackInfo, hex: HexId): number => (s.key === 'a' ? Infinity : dist(s.hex, hex));
    const m = planCounterattack(['L'], [slow, quick], reachOne, () => 5, BUDGET, P);
    expect(m.has('a')).toBe(false);
    // A stack alone in its hex that reaches is still sent.
    expect([...planCounterattack(['L'], [quick], reachOne, () => 5, BUDGET, P).keys()]).toEqual(['b']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// defendAssignments through buildTurnPlan

describe('defender plans', () => {
  it('sk-s8: exit posture, no stack is sent onto an exit hex, the goal hexes keep 2 hexes off the exit', async () => {
    const { sc, att, ctx } = await defenderStart('sk-s8');
    const exits = new Set(sc.exits!.find((e) => e.side === att)!.hexes);
    const plan = buildTurnPlan(ctx);
    expect(plan.posture).toBe('exit');
    for (const a of plan.assignments) {
      if (a.goalHex !== null && a.goalHex !== a.stack.hex) expect(exits.has(a.goalHex)).toBe(false);
    }
    for (const g of plan.goalHexes) expect(exits.has(g)).toBe(false);
  }, 120_000);

  it('clear posture: every stack holds in place and the penalty is raised by wPreserve', async () => {
    const { ctx } = await defenderStart('lma-6');
    const plan = buildTurnPlan(ctx);
    expect(plan.posture).toBe('clear');
    for (const a of plan.assignments) {
      expect(a.role).toBe('hold');
      if (!a.stack.offboard) expect(a.goalHex).toBe(a.stack.hex);
    }
    expect(plan.penalty).toBeCloseTo(vetoPenalty(plan.tree, P) + P.wPreserve, 9);
  }, 120_000);

  it('sk-s7: hold posture, stacks on attacker goal hexes HOLD there', async () => {
    const { ctx } = await defenderStart('sk-s7');
    const plan = buildTurnPlan(ctx);
    expect(plan.posture).toBe('hold');
    expect(plan.goalHexes.length).toBeGreaterThan(0);
    const goals = new Set(plan.goalHexes);
    for (const a of plan.assignments) {
      if (!a.stack.broken && goals.has(a.stack.hex)) {
        expect(a.role).toBe('hold');
        expect(a.goalHex).toBe(a.stack.hex);
      }
    }
  }, 120_000);

  it('sk-s7: a goal hex the attacker Controls (vacated) draws a counterattacker', async () => {
    const sc = scenarioById('sk-s7')!;
    const def = defenderOf(sc);
    const att = attackerOf(sc);
    const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.turn === 1 && s.phase === 'RPh' && s.attacker === def });
    // The attacker Controls the target hex nearest to a defender stack (no unit of either side in it).
    const card = sc.victory[0] as { of: { kind: string; of?: { kind: string; hexes?: HexId[] }[] }[] };
    const targets = card.of.find((c) => c.kind === 'any')!.of!.find((c) => c.kind === 'controlHexes')!.hexes!;
    const occupied = new Set(Object.values(state.pieces).flatMap((p) => (p.loc.kind === 'hex' ? [p.loc.hex] : [])));
    const free = targets.filter((h) => !occupied.has(h));
    expect(free.length).toBeGreaterThan(0);
    const ctl = (state.ext['sk1.control'] as { hexes: Record<HexId, SideId>; buildings: Record<string, SideId> } | undefined) ?? { hexes: {}, buildings: {} };
    const lost = free[0]!;
    const s: GameState = { ...state, ext: { ...state.ext, 'sk1.control': { ...ctl, hexes: { ...ctl.hexes, [lost]: att } } } };
    const plan = buildTurnPlan(ctxOf(sc, engine, s, def));
    expect(plan.posture).toBe('hold');
    const movers = plan.assignments.filter((a) => a.role === 'maneuver');
    expect(movers.map((a) => a.goalHex)).toEqual([lost]);
    expect(movers[0]!.path?.reachable).toBe(true);
    expect(plan.goalHexes).toContain(lost);
  }, 120_000);

  it('sk-s7: the attacker has ACHIEVED its control goal: posture stays hold and the lost hexes are counterattacked', async () => {
    const sc = scenarioById('sk-s7')!;
    const def = defenderOf(sc);
    const att = attackerOf(sc);
    const { engine, state } = await advanceUntil({ scenario: sc, seed: 'd0', until: (s) => s.turn === 1 && s.phase === 'RPh' && s.attacker === def });
    const card = sc.victory[0] as { of: { kind: string; of?: { kind: string; hexes?: HexId[]; atLeast?: number }[] }[] };
    const ctlVc = card.of.find((c) => c.kind === 'any')!.of!.find((c) => c.kind === 'controlHexes')!;
    const targets = ctlVc.hexes!;
    const ctl = (state.ext['sk1.control'] as { hexes: Record<HexId, SideId>; buildings: Record<string, SideId> } | undefined) ?? { hexes: {}, buildings: {} };
    const hexes: Record<HexId, SideId> = { ...ctl.hexes };
    for (const h of targets) hexes[h] = att;
    const s: GameState = { ...state, ext: { ...state.ext, 'sk1.control': { ...ctl, hexes } } };
    const ctx = ctxOf(sc, engine, s, def);
    const tree = buildGoalTree(ctx.env, att);
    const control = tree.roots[0]!.children.find((c) => c.verb === 'any')!.children.find((c) => c.verb === 'control')!;
    expect(control.achieved).toBe(true);
    const plan = buildTurnPlan(ctx);
    expect(plan.posture).toBe('hold');
    // Every target hex is the attacker's, so the control leaf itself gives no goal hex (`goalHexesFor`: unheld targets);
    // the goal hexes are the lost hexes the defender sends counterattackers to (`retaken`, role maneuver).
    const retaken = plan.assignments.filter((a) => a.role === 'maneuver').map((a) => a.goalHex!);
    expect(retaken.length).toBeGreaterThan(0);
    expect(plan.goalHexes).toEqual([...new Set(retaken)].sort());
    for (const h of plan.goalHexes) expect(targets).toContain(h);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// games

describe('heuristic2 as the defender', () => {
  it.each(['d0', 'd1'])('sk-s8 %s: no defender stack ever ends its movement on the exit hexes (vs random)', async (seed) => {
    const sc = scenarioById('sk-s8')!;
    const def = defenderOf(sc);
    const att = attackerOf(sc);
    const exits = new Set(sc.exits!.find((e) => e.side === att)!.hexes);
    const bad: string[] = [];
    const m = await playMatch({
      scenario: sc,
      seed,
      bots: seat(sc, def, heuristic2Bot, randomBot),
      onDecision: (ev) => {
        // Outside its own Movement Phase (a stack may cross an exit hex on the way to its goal hex, but must not stay).
        if (ev.real.attacker !== def || ev.real.phase === 'MPh') return;
        for (const pc of Object.values(ev.real.pieces)) {
          if (pc.side === def && pc.loc.kind === 'hex' && exits.has(pc.loc.hex)) bad.push(`turn ${ev.real.turn} ${ev.real.phase}: ${pc.loc.hex}`);
        }
      },
    });
    expect(m.capped).toBe(false);
    expect(bad).toEqual([]);
  }, 120_000);

  it.each(['sk-s7', 'demo-crossroads'])('%s d0: wins vs pass', async (id) => {
    const sc = scenarioById(id)!;
    const def = defenderOf(sc);
    // The defender's prep fire never leaves a Prep Fire marker into the attacker's Player Turn (it would forbid its
    // Defensive Fire there).
    const marked: string[] = [];
    const m = await playMatch({
      scenario: sc,
      seed: 'd0',
      bots: seat(sc, def, heuristic2Bot, passBot),
      onDecision: (ev) => {
        if (ev.real.attacker === def) return;
        for (const pc of Object.values(ev.real.pieces)) if (pc.side === def && pc.tags['fire'] === 'prep') marked.push(`${pc.id}@${ev.real.turn}`);
      },
    });
    expect(m.capped).toBe(false);
    expect(m.winner).toBe(def);
    expect(marked).toEqual([]);
  }, 120_000);
});

describe('defender prep fire and the next Defensive Fire Phase', () => {
  it('demo-armor d0 (vs heuristic2 attacker): no defender unit keeps a Prep Fire marker into the attacker Player Turn', async () => {
    const sc = scenarioById('demo-armor')!;
    const def = defenderOf(sc);
    const prepFired = new Set<PieceId>();
    const defFired = new Set<PieceId>();
    let prepMarkedInOppTurn = 0;
    const firers = (a: { type: string; decl?: unknown; shot?: unknown }): PieceId[] => {
      if (a.type === 'fire' || a.type === 'defFire') {
        const d = a.decl as { units: PieceId[] };
        return d.units;
      }
      if (a.type === 'fire.ordnance' || a.type === 'defFire.ordnance') return [(a.shot as { weapon: PieceId }).weapon];
      return [];
    };
    const m = await playMatch({
      scenario: sc,
      seed: 'd0',
      bots: seat(sc, def, heuristic2Bot, heuristic2Bot),
      onDecision: (ev) => {
        if (ev.real.attacker !== def) {
          for (const pc of Object.values(ev.real.pieces)) if (pc.side === def && pc.tags['fire'] === 'prep') prepMarkedInOppTurn++;
        }
        if (ev.side !== def) return;
        if (ev.view.phase === 'PFPh') firers(ev.action as never).forEach((u) => prepFired.add(u));
        if (ev.view.phase === 'DFPh' && ev.view.attacker !== def) firers(ev.action as never).forEach((u) => defFired.add(u));
      },
    });
    expect(m.capped).toBe(false);
    expect(prepMarkedInOppTurn).toBe(0);
    // Diagnostic only (not a gate): how many prep firers also fired defensively.
    console.log(`demo-armor d0 defender: prep firers ${prepFired.size}, of them DFPh firers ${[...prepFired].filter((u) => defFired.has(u)).length}`);
  }, 120_000);
});
