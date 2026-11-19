import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { hexOfLoc, redactState, statics } from '@asl/rules';
import type { FireDeclaration, OrdnanceShot } from '@asl/rules';
import type { Action, Engine, GameState, HexId, Piece, SideId } from '@asl/engine';
import { decide, makeHeuristic2Bot, makeHeuristicBot, passBot, randomBot, rngFor } from '../src';
import type { BotRuntime } from '../src';
import { newMemory } from '../src/heuristic2/context';
import type { H2Context } from '../src/heuristic2/context';
import { chooseFire, outcomeVector, relevance, scoreFire2 } from '../src/heuristic2/fire';
import { DEFAULT_PARAMS2, mergeParams2 } from '../src/heuristic2/params';
import type { TurnPlan } from '../src/heuristic2/plan';
import { attackerOf, playMatch } from './harness';

const P = DEFAULT_PARAMS2;

/** `bot` on `side`, `opp` on every other side. */
function seat(sc: { sides: { side: SideId }[] }, side: SideId, bot: BotRuntime, opp: BotRuntime): Record<SideId, BotRuntime> {
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === side ? bot : opp;
  return bots;
}

function ctxOf(engine: Engine, view: GameState, side: SideId, legal: Action[], p = P): H2Context {
  const sc = scenarioById('sk-s17')!;
  return { env: engine.env(view), view, side, legal, rand: () => 0.5, p, mem: newMemory(), init: { scenario: sc, side, engine, seed: 'd0' }, hooks: {} };
}

interface Pfph {
  engine: Engine;
  view: GameState;
  /** The real state of the decision (to validate derived declarations). */
  real: GameState;
  legal: Action[];
  plan: TurnPlan;
}

let cached: Promise<Pfph> | undefined;

/** The first br PFPh decision of sk-s17 (H2 br vs pass, seed d0) with a `fire` action, and the plan current then. */
function firstPfph(): Promise<Pfph> {
  cached ??= (async () => {
    const sc = scenarioById('sk-s17')!;
    const br = attackerOf(sc);
    let current: TurnPlan | undefined;
    let found: Omit<Pfph, 'engine'> | undefined;
    await playMatch({
      scenario: sc,
      seed: 'd0',
      bots: seat(sc, br, makeHeuristic2Bot({}, { onPlan: (pl) => (current = pl) }), passBot),
      stepCap: 1500,
      onDecision: (ev) => {
        if (found || ev.side !== br || ev.view.phase !== 'PFPh' || ev.view.attacker !== br) return;
        if (ev.legal.some((a) => a.type === 'fire')) found = { view: ev.view, real: ev.real, legal: ev.legal, plan: current! };
      },
    });
    expect(found).toBeDefined();
    const { engine } = newGame(sc, 'd0', { los: 'grid' });
    return { engine, ...found! };
  })();
  return cached;
}

const declOf = (a: Action) => a.decl as FireDeclaration;
const subset = (a: string[], b: string[]) => a.every((x) => b.includes(x));

/** The enemy units (pieces) in a Location of the view. */
function enemyUnitsAt(view: GameState, engine: Engine, side: SideId, hex: HexId): Piece[] {
  const counters = statics(engine.env(view)).counters;
  return Object.values(view.pieces).filter((pc) => {
    if (pc.side === side || pc.loc.kind !== 'hex' || pc.loc.hex !== hex) return false;
    const d = counters[pc.defId];
    return !d || d.kind === 'squad' || d.kind === 'hs' || d.kind === 'crew' || d.kind === 'leader';
  });
}

describe('outcomeVector', () => {
  it('sk-s17 first br PFPh: components in [0,1], elim + brk ≤ 1; a larger group does at least as much', async () => {
    const { engine, view, real, legal } = await firstPfph();
    const env = engine.env(view);
    const fires = legal.filter((a) => a.type === 'fire');
    expect(fires.length).toBeGreaterThan(0);
    let positive = 0;
    for (const a of fires) {
      const o = outcomeVector(env, 'br', 'fire', declOf(a), P);
      for (const x of [o.elim, o.brk, o.pin]) {
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x).toBeLessThanOrEqual(1);
      }
      expect(o.elim + o.brk).toBeLessThanOrEqual(1 + 1e-9);
      if (o.elim + o.brk + o.pin > 0) positive++;
    }
    expect(positive).toBeGreaterThan(0);
    // Nested pairs: legal pairs whose firers nest, plus, since the rules offer each hex's whole group only, every
    // legal group with one unit (and the SW it holds) left out, kept when the engine accepts that declaration too.
    const pairs: [FireDeclaration, FireDeclaration][] = [];
    for (const big of fires) {
      const b = declOf(big);
      for (const small of fires) {
        const s = declOf(small);
        if (b.target !== s.target || JSON.stringify(b.directors ?? []) !== JSON.stringify(s.directors ?? [])) continue;
        if (!subset(s.units, b.units) || !subset(s.sw, b.sw) || s.units.length + s.sw.length >= b.units.length + b.sw.length) continue;
        pairs.push([b, s]);
      }
      if (b.units.length < 2) continue;
      for (const u of b.units) {
        const heldByU = (w: string) => {
          const pc = view.pieces[w];
          return pc?.loc.kind === 'held' && pc.loc.by === u;
        };
        const s: FireDeclaration = { ...b, units: b.units.filter((x) => x !== u), sw: b.sw.filter((w) => !heldByU(w)) };
        if (engine.validate(real, { ...big, decl: s }) === null) pairs.push([b, s]);
      }
    }
    for (const [b, s] of pairs) {
      const ob = outcomeVector(env, 'br', 'fire', b, P);
      const os = outcomeVector(env, 'br', 'fire', s, P);
      expect(ob.elim + ob.brk).toBeGreaterThanOrEqual(os.elim + os.brk - 1e-12);
    }
    const compared = pairs.length;
    expect(compared).toBeGreaterThan(0);
  }, 180_000);
});

describe('relevance and scoreFire2', () => {
  it('a blocker is worth 1.2, another target 0.2; every target pinned × 0.2; the score scales with relevance', async () => {
    const { engine, view, legal, plan } = await firstPfph();
    const ctx = ctxOf(engine, view, 'br', legal);
    // Both copies make every own unit SUPPORT, so no PFPh opportunity penalty enters the scores (the first sk-s17 plan
    // has no SUPPORT stack); the relevance terms read only goalHexes, blockers and the goal tree.
    const byUnit = new Map([...plan.byUnit].map(([u, as]) => [u, { ...as, role: 'support' as const }]));
    const asBlocker = (T: HexId): TurnPlan => ({ ...plan, byUnit, goalHexes: [], blockers: [T] });
    const asOther = (): TurnPlan => ({ ...plan, byUnit, goalHexes: [], blockers: [] });
    const a = legal.find((x) => {
      if (x.type !== 'fire') return false;
      const T = hexOfLoc(declOf(x).target);
      return (scoreFire2(ctx, asOther(), x) ?? 0) > 0 && (scoreFire2(ctx, asBlocker(T), x) ?? 0) > 0;
    });
    expect(a).toBeDefined();
    const T = hexOfLoc(declOf(a!).target);
    const units = enemyUnitsAt(view, engine, 'br', T);
    expect(units.length).toBeGreaterThan(0);
    expect(relevance(asBlocker(T), T, units, P, ctx.env)).toBeCloseTo(1.2, 12);
    expect(relevance(asOther(), T, units, P, ctx.env)).toBeCloseTo(0.2, 12);
    const pinned = units.map((u) => ({ ...u, tags: { ...u.tags, pinned: true } }));
    expect(relevance(asBlocker(T), T, pinned, P, ctx.env)).toBeCloseTo(1.2 * 0.2, 12);
    expect(relevance(asOther(), T, pinned, P, ctx.env)).toBeCloseTo(0.2 * 0.2, 12);

    const hi = scoreFire2(ctx, asBlocker(T), a!)!;
    const lo = scoreFire2(ctx, asOther(), a!)!;
    expect(hi / lo).toBeCloseTo(6, 6);
    // Non-fire actions are not scored.
    const end = legal.find((x) => x.type === 'endPhase');
    if (end) expect(scoreFire2(ctx, plan, end)).toBeNull();
  }, 180_000);

  it('fireEndBelow: with a threshold of 1e9 chooseFire takes nothing', async () => {
    const { engine, view, legal, plan } = await firstPfph();
    const ctx = ctxOf(engine, view, 'br', legal, mergeParams2({ fireEndBelow: 1e9 }));
    expect(chooseFire(ctx, plan, legal)).toBeNull();
  }, 180_000);
});

describe('ordnance', () => {
  it('no target, no shot: a legal fire.ordnance aimed at an empty map hex scores 0', async () => {
    const sc = scenarioById('demo-gun-line')!;
    const { engine, state: s0 } = newGame(sc, 's', { los: 'grid' });
    const sessions = new Map<SideId, Awaited<ReturnType<typeof randomBot.start>>>();
    const rands = new Map<SideId, () => number>();
    for (const s of sc.sides) {
      sessions.set(s.side, await randomBot.start({ scenario: sc, side: s.side, engine, seed: 's' }));
      rands.set(s.side, rngFor('s', s.side, 'x'));
    }
    let state = s0;
    let hit: { view: GameState; side: SideId; action: Action } | undefined;
    for (let i = 0; i < 4000 && !state.result && !hit; i++) {
      const side = engine.currentDecision(state)!.owner;
      const legal = engine.legalActions(state, side);
      const ord = legal.find((a) => a.type === 'fire.ordnance');
      if (ord) {
        hit = { view: redactState(engine, state, side), side, action: ord };
        break;
      }
      const a = await decide(engine, state, side, sessions.get(side)!, { rand: rands.get(side)! });
      state = engine.submit(state, a!).state;
    }
    expect(hit).toBeDefined();
    const { view, side, action } = hit!;
    const env = engine.env(view);
    const occupied = new Set(Object.values(view.pieces).flatMap((pc) => (pc.loc.kind === 'hex' ? [pc.loc.hex] : [])));
    const empty = [...statics(env).map.hexes()]
      .map((h) => h.id)
      .filter((h) => !occupied.has(h))
      .sort()[0]!;
    expect(empty).toBeDefined();
    const shot = action.shot as OrdnanceShot;
    const moved: Action = { ...action, shot: { ...shot, target: empty } };
    const ctx: H2Context = { ...ctxOf(engine, view, side, [moved]), init: { scenario: sc, side, engine, seed: 's' } };
    const plan: TurnPlan = {
      key: `${view.turn}|${view.attacker}`,
      budget: { turn: view.turn, ownMphLeft: 1, lastOwnTurn: false, secretLength: false },
      tree: { side, offensive: false, roots: [], vetoes: [] },
      opponent: { side: '', offensive: false, roots: [], vetoes: [] },
      active: { chosen: [], leaves: [] },
      threat: { at: () => 0, sources: () => [] } as unknown as TurnPlan['threat'],
      assignments: [],
      byUnit: new Map(),
      goalHexes: [],
      blockers: [empty],
      penalty: 0,
      posture: null,
    };
    expect(scoreFire2(ctx, plan, moved)).toBe(0);
  }, 180_000);
});

describe('behaviour', () => {
  it('sk-s17 vs pass (d0) through Turn 3: H2 br prep fires at most half as often as R1 br', async () => {
    const sc = scenarioById('sk-s17')!;
    const br = attackerOf(sc);
    const count = async (bot: BotRuntime): Promise<number> => {
      let n = 0;
      await playMatch({
        scenario: sc,
        seed: 'd0',
        bots: seat(sc, br, bot, passBot),
        onDecision: (ev) => {
          if (ev.side === br && ev.view.turn <= 3 && ev.view.phase === 'PFPh' && (ev.action.type === 'fire' || ev.action.type === 'fire.ordnance')) n++;
        },
      });
      return n;
    };
    const h2 = await count(makeHeuristic2Bot());
    const r1 = await count(makeHeuristicBot());
    expect(r1).toBeGreaterThan(0);
    expect(h2).toBeLessThanOrEqual(0.5 * r1);
  }, 600_000);
});
