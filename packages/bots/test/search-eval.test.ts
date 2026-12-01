import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { isPersonnelDef, observeVictory, redactState, squadEquivalentsLost, statics } from '@asl/rules';
import type { ScenarioDef } from '@asl/rules';
import type { Engine, GameState, HexId, SideId } from '@asl/engine';
import { rngFor } from '../src';
import { evaluate, evaluateProgress, evaluationTerms, progressOf, sideQuantities } from '../src/search/eval';
import { SEARCH_SCENARIOS } from '../src/search/scenarios';
import { buildGoalTree } from '../src/heuristic2/vc';
import type { GoalTree } from '../src/heuristic2/vc';

/** Plays `n` decisions (or to the end) with the seeded random driver. */
function play(id: string, n: number, seed = 'evl'): { engine: Engine; state: GameState; sides: SideId[] } {
  const sc = scenarioById(id)!;
  const { engine, state: s0 } = newGame(sc, seed, { los: 'grid' });
  const rand = rngFor(seed, 'driver', 'random');
  let state = s0;
  for (let i = 0; i < n && !state.result; i++) {
    const dec = engine.currentDecision(state);
    if (!dec) break;
    const legal = engine.legalActions(state, dec.owner);
    if (legal.length === 0) break;
    state = engine.submit(state, legal[Math.floor(rand() * legal.length)]!).state;
  }
  return { engine, state, sides: sc.sides.map((s) => s.side) };
}


type Casualty = { unit: string; side: SideId; kind: 'eliminated' | 'reduced'; defId: string; vp: number; turn: number; phase: string; reason: string };

/** A mutable deep copy of a (frozen) state. */
const thaw = (s: GameState): GameState => structuredClone(s);

/** The same engine with the scenario replaced by `patch(scenario)` wherever `statics(env)` is read. */
function withScenario(engine: Engine, patch: (sc: ScenarioDef) => ScenarioDef): Engine {
  const env = (v: GameState) => {
    const e = engine.env(v);
    const st = statics(e);
    return { ...e, statics: { ...st, scenario: patch(st.scenario) } };
  };
  return { env } as unknown as Engine;
}

/** Initial squad equivalents of a side, from the scenario's forces (squad 1, half-squad and crew 1/2). */
function initialSe(engine: Engine, state: GameState, side: SideId): number {
  const st = statics(engine.env(state));
  let se = 0;
  for (const f of st.scenario.forces) {
    if (f.side !== side) continue;
    for (const u of f.units) {
      const d = st.counters[u.def];
      if (d && (d.kind === 'squad' || d.kind === 'hs' || d.kind === 'crew')) se += (d.kind === 'squad' ? 1 : 0.5) * u.count;
    }
  }
  return se;
}

/** `n` squads of `side` eliminated, as the engine's casualty ledger records them. */
function withLosses(engine: Engine, state: GameState, side: SideId, n: number): GameState {
  const st = statics(engine.env(state));
  const squad = Object.values(state.pieces).find((p) => p.side === side && st.counters[p.defId]?.kind === 'squad')!;
  const out = thaw(state);
  const key = 'sk1.casualties';
  const ledger = ((out.ext[key] as Casualty[] | undefined) ?? []).slice();
  for (let i = 0; i < n; i++) ledger.push({ unit: squad.id, side, kind: 'eliminated', defId: squad.defId, vp: 1, turn: 1, phase: 'x', reason: 'test' });
  out.ext[key] = ledger;
  return out;
}

/** The personnel (leaders and MMC) of a side standing in a map hex. */
const personnelOf = (engine: Engine, state: GameState, side: SideId) => {
  const st = statics(engine.env(state));
  return Object.values(state.pieces).filter(
    (p) => p.side === side && p.loc.kind === 'hex' && !!st.map.hex(p.loc.hex) && !!st.counters[p.defId] && isPersonnelDef(st.counters[p.defId]!),
  );
};

describe('[EVL-001] evaluation function', () => {
  for (const id of ['sk-s7', 'sk-s31', 'lma-6']) {
    it(`antisymmetric on non-terminal views of ${id}`, () => {
      for (const n of [0, 25, 60]) {
        const { engine, state, sides } = play(id, n);
        expect(state.result).toBeNull();
        const [a, b] = sides as [SideId, SideId];
        const va = evaluate(redactState(engine, state, a), a, engine);
        const vb = evaluate(redactState(engine, state, b), b, engine);
        // The same view for both sides, so antisymmetry is exact.
        const view = redactState(engine, state, a);
        expect(evaluate(view, a, engine) + evaluate(view, b, engine)).toBe(0);
        expect(Math.abs(va)).toBeLessThanOrEqual(1);
        expect(Math.abs(vb)).toBeLessThanOrEqual(1);
      }
    });
  }

  it('is not degenerate: some non-terminal view has a non-zero value', () => {
    const values: number[] = [];
    for (const id of ['sk-s7', 'sk-s31', 'lma-6']) {
      for (const n of [0, 25, 60]) {
        const { engine, state, sides } = play(id, n);
        values.push(evaluate(redactState(engine, state, sides[0]!), sides[0]!, engine));
      }
    }
    expect(values.some((v) => v !== 0)).toBe(true);
  });

  it('a finished game is +1 for the winner, -1 for the loser, 0 for a draw (from the engine outcome)', () => {
    const { engine, state, sides } = play('sk-s7', 0);
    const [a, b] = sides as [SideId, SideId];
    const done = (winner: SideId | null): GameState => ({ ...state, result: { winner, reason: 'test' } });
    expect(evaluate(done(a), a, engine)).toBe(1);
    expect(evaluate(done(a), b, engine)).toBe(-1);
    expect(evaluate(done(b), a, engine)).toBe(-1);
    expect(evaluate(done(b), b, engine)).toBe(1);
    expect(evaluate(done(null), a, engine)).toBe(0);
    expect(evaluate(done(null), b, engine)).toBe(0);
  });

  it('a really finished game (played to its end) is terminal for both sides', () => {
    const sc = scenarioById('sk-s7')!;
    const { engine, state: s0 } = newGame(sc, 'evl-end', { los: 'grid' });
    let state = s0;
    for (let i = 0; i < 6000 && !state.result; i++) {
      const dec = engine.currentDecision(state)!;
      const legal = engine.legalActions(state, dec.owner);
      // First end-type legal action, else the first legal action: the cheapest way to run the clock out.
      const pick = legal.find((a) => a.type === 'endPhase' || a.type === 'defPass') ?? legal[0]!;
      state = engine.submit(state, pick).state;
    }
    expect(state.result).not.toBeNull();
    const [a, b] = sc.sides.map((s) => s.side) as [SideId, SideId];
    const w = state.result!.winner;
    const va = evaluate(redactState(engine, state, a), a, engine);
    const vb = evaluate(redactState(engine, state, b), b, engine);
    expect([va, vb]).toEqual(w === a ? [1, -1] : w === b ? [-1, 1] : [0, 0]);
  });

  it('a side without a goal tree contributes progress 0', () => {
    const tree = (roots: { progress: number }[]): GoalTree => ({ side: 'x', offensive: roots.length > 0, roots: roots as never, vetoes: [] });
    expect(progressOf(tree([]))).toBe(0);
    expect(progressOf(tree([{ progress: 0.25 }, { progress: 0.75 }]))).toBe(0.75);
  });

  it('[EVL-001] on a real position the side without roots is valued minus the other side progress by evaluateProgress, with no error', () => {
    const withProgress: number[] = [];
    for (const n of [0, 25, 60, 100]) {
      const { engine, state, sides } = play('sk-s7', n);
      const [a, b] = sides as [SideId, SideId];
      const view = redactState(engine, state, a);
      const env = engine.env(view);
      const trees = { [a]: buildGoalTree(env, a), [b]: buildGoalTree(env, b) };
      const bare = sides.filter((x) => trees[x]!.roots.length === 0);
      expect(bare).toHaveLength(1); // exactly one side of sk-s7 has no goal tree
      const bareSide = bare[0]!;
      const other = bareSide === a ? b : a;
      const otherProgress = progressOf(trees[other]!);
      expect(progressOf(trees[bareSide]!)).toBe(0);
      expect(evaluateProgress(view, bareSide, engine)).toBe(-otherProgress);
      expect(evaluateProgress(view, other, engine)).toBe(otherProgress);
      // Its `p` is 0 in the v2 quantities too, whatever the other terms say.
      expect(sideQuantities(view, bareSide, engine).p).toBe(0);
      expect(sideQuantities(view, other, engine).p).toBe(otherProgress);
      withProgress.push(otherProgress);
    }
    expect(withProgress.some((x) => x > 0)).toBe(true);
  });
});

describe('[EVL-001] evaluation v2: terms P, M, A', () => {
  const WEIGHTED: [string, number][] = [['sk-s7', 40], ['sk-s31', 25], ['lma-6', 60], ['sk-s28', 30], ['lma-8', 20]];

  it('the value is clip(0.4 P + 0.3 M + 0.3 A) of the per-side quantities, with P, A own minus opponent and M opponent minus own', () => {
    let allThree = 0;
    for (const [id, n] of WEIGHTED) {
      const { engine, state: s0, sides } = play(id, n);
      const [a, b] = sides as [SideId, SideId];
      for (const lost of [0, 1, 3]) {
        const state = withLosses(engine, s0, b, lost);
        const view = redactState(engine, state, a);
        const qa = sideQuantities(view, a, engine);
        const qb = sideQuantities(view, b, engine);
        const P = qa.p - qb.p;
        const M = qb.l - qa.l;
        const A = qa.a - qb.a;
        expect(evaluationTerms(view, a, engine)).toEqual({ P, M, A });
        expect(evaluate(view, a, engine)).toBe(Math.min(1, Math.max(-1, 0.4 * P + 0.3 * M + 0.3 * A)));
        if (P !== 0 && M !== 0 && A !== 0) allThree++;
        for (const q of [qa, qb]) for (const x of [q.p, q.l, q.a]) expect(x >= 0 && x <= 1).toBe(true);
      }
    }
    // The weights are exercised: some position has all three terms non-zero.
    expect(allThree).toBeGreaterThan(0);
  });

  it('p is the progress of the best goal-tree root of the side, from buildGoalTree', () => {
    const { engine, state, sides } = play('sk-s31', 40);
    const env = engine.env(state);
    for (const side of sides) expect(sideQuantities(state, side, engine).p).toBe(progressOf(buildGoalTree(env, side)));
  });

  it('M sign: the opponent losing half of its initial squad equivalents and the side none gives M = +0.5, swapped -0.5', () => {
    const { engine, state: s0, sides } = play('lma-6', 0);
    // Whole squads: lost / initial is half when `n` squads are half of the initial squad equivalents.
    const b = sides.find((x) => Number.isInteger(initialSe(engine, s0, x) / 2))!;
    const a = sides.find((x) => x !== b)!;
    const n = initialSe(engine, s0, b) / 2;
    expect(Number.isInteger(n)).toBe(true);
    const state = withLosses(engine, s0, b, n);
    expect(sideQuantities(state, b, engine).l).toBe(0.5);
    expect(sideQuantities(state, a, engine).l).toBe(0);
    expect(evaluationTerms(state, a, engine).M).toBe(0.5);
    expect(evaluationTerms(state, b, engine).M).toBe(-0.5);
    // The opponent's losses raise the value, own losses lower it (the losses change no goal or position here).
    expect(evaluate(state, a, engine)).toBeGreaterThan(evaluate(s0, a, engine));
    expect(evaluate(state, b, engine)).toBeLessThan(evaluate(s0, b, engine));
  });

  it('l is the squadEquivalentsLost of the side over its initial squad equivalents (hard-coded initial values)', () => {
    // Initial squad equivalents counted by hand from the scenario definitions (squad 1, count as listed, reinforcements
    // that enter later included, leaders not counted):
    //   demo-crossroads ge: squads 467, 467, 447, 447 = 4
    //   demo-crossroads am: 747 + 666 x2 + 666 + 667 + (enter) 546 + 536 = 1 + 2 + 1 + 1 + 2 = 7
    //   sk-s31 am: 666 x1 + 666 x5 = 6;  sk-s31 it (all enter): 346 x1 + 346 x2 + 346 x6 + 336 x4 = 13
    const cases: [string, SideId, number][] = [
      ['demo-crossroads', 'ge' as SideId, 4],
      ['demo-crossroads', 'am' as SideId, 7],
      ['sk-s31', 'am' as SideId, 6],
      ['sk-s31', 'it' as SideId, 13],
    ];
    for (const [id, side, initial] of cases) {
      const { engine, state: s0 } = play(id, 0);
      expect(initialSe(engine, s0, side)).toBe(initial);
      for (const n of [1, 2]) {
        const state = withLosses(engine, s0, side, n);
        expect(squadEquivalentsLost(engine.env(state), side)).toBe(n);
        expect(sideQuantities(state, side, engine).l).toBe(n / initial);
      }
    }
  });

  it('every search scenario observes its victory conditions without throwing; only demo-armor names no target hex', () => {
    const noHex: string[] = [];
    for (const id of SEARCH_SCENARIOS) {
      const { engine, state, sides } = play(id, 0);
      const env = engine.env(state);
      // Not swallowed: a throw here would make `a` silently 0 for both sides in the gate.
      const observations = observeVictory(env);
      const hexes = (side: SideId): number => {
        let n = 0;
        const walk = (o: (typeof observations)[number]): void => {
          if (o.side === side) for (const t of o.targets) n += t.hexes.length;
          o.children.forEach(walk);
        };
        observations.forEach(walk);
        return n;
      };
      if (!sides.some((x) => hexes(x) > 0)) noHex.push(id);
      // `evaluate` does not throw either, on the same state, for both sides.
      for (const x of sides) expect(Number.isFinite(evaluate(state, x, engine))).toBe(true);
    }
    // demo-armor's only condition (afvLead) has no hex target, so its `a` is 0 by the spec; no other scenario is dead.
    expect(noHex).toEqual(['demo-armor']);
  });

  it('an unobservable `custom` condition gives no target hexes, but any other observation failure is not swallowed', () => {
    const { engine, state, sides } = play('lma-6', 0);
    const side = sides[0]!;
    const custom = withScenario(engine, (sc) => ({ ...sc, victory: [{ kind: 'custom', side, module: 'x' }] }));
    expect(sideQuantities(state, side, custom).a).toBe(0);
    expect(Number.isFinite(evaluate(state, side, custom))).toBe(true);
    const broken = withScenario(engine, (sc) => ({
      ...sc,
      victory: [{ kind: 'controlHexes', side, hexes: undefined as never, atLeast: 1 }],
    }));
    expect(() => sideQuantities(state, side, broken)).toThrow();
  });

  it('zero initial squad equivalents: l is 0 and nothing divides by zero', () => {
    const { engine, state: s0, sides } = play('lma-6', 0);
    const [a, b] = sides as [SideId, SideId];
    const bare = withScenario(engine, (sc) => ({ ...sc, forces: sc.forces.filter((f) => f.side !== b) }));
    const state = withLosses(engine, s0, b, 2);
    const q = sideQuantities(state, b, bare);
    expect(q.l).toBe(0);
    const v = evaluate(state, a, bare);
    expect(Number.isFinite(v)).toBe(true);
    expect(evaluationTerms(state, a, bare).M).toBe(0);
  });

  it('a is 1 / (1 + d / 5) with d the mean distance of the side personnel to the nearest target hex', () => {
    for (const [id, n] of [['lma-6', 60], ['lma-6', 90], ['sk-s31', 40], ['demo-crossroads', 20]] as [string, number][]) {
      const { engine, state, sides } = play(id, n);
      const env = engine.env(state);
      const { map } = statics(env);
      const targets = (side: SideId): HexId[] => {
        const out: HexId[] = [];
        const walk = (o: ReturnType<typeof observeVictory>[number]): void => {
          if (o.side === side) for (const t of o.targets) out.push(...t.hexes);
          o.children.forEach(walk);
        };
        observeVictory(env).forEach(walk);
        return out;
      };
      let positive = 0;
      for (const side of sides) {
        const hexes = targets(side);
        const units = personnelOf(engine, state, side).filter((p) => p.loc.kind === 'hex' && !!map.hex(p.loc.hex) && p.tags['broken'] !== true);
        let expected = 0;
        if (hexes.length > 0 && units.length > 0) {
          let sum = 0;
          for (const u of units) sum += Math.min(...hexes.map((h) => (u.loc as { hex: HexId }).hex === h ? 0 : map.distance((u.loc as { hex: HexId }).hex, h)));
          expected = 1 / (1 + sum / units.length / 5);
        }
        expect(sideQuantities(state, side, engine).a).toBeCloseTo(expected, 12);
        if (expected > 0) positive++;
      }
      expect(positive).toBeGreaterThan(0);
    }
  });

  it('approach rises as the personnel of the side step onto its target hex', () => {
    const { engine, state, sides } = play('demo-crossroads', 0);
    const st = statics(engine.env(state));
    const side = sides.find((x) => sideQuantities(state, x, engine).a > 0)!;
    const vc = st.scenario.victory.find((v) => v.side === side && v.kind === 'controlHexes') as { hexes: HexId[] };
    const target = st.map.hex(vc.hexes[0]!)!.id;
    const moved = thaw(state);
    for (const p of personnelOf(engine, moved, side)) if (p.loc.kind === 'hex') moved.pieces[p.id]!.loc = { kind: 'hex', hex: target } as never;
    // Every unit on its target hex: d = 0 and a = 1.
    expect(sideQuantities(moved, side, engine).a).toBe(1);
    expect(sideQuantities(moved, side, engine).a).toBeGreaterThan(sideQuantities(state, side, engine).a);
  });

  it('a is 0 when the victory conditions name no target hex (targets that are not hexes are ignored)', () => {
    // demo-armor: the attacker's afvLead condition has no hex target at all.
    const { engine, state, sides } = play('demo-armor', 0);
    for (const side of sides) expect(sideQuantities(state, side, engine).a).toBe(0);
    expect(evaluationTerms(state, sides[0]!, engine).A).toBe(0);
    // And with the scenario's victory conditions removed altogether: no goal tree, no target, no error.
    const noVc = withScenario(engine, (sc) => ({ ...sc, victory: [] }));
    const lma = play('lma-6', 0);
    const bare = withScenario(lma.engine, (sc) => ({ ...sc, victory: [] }));
    for (const side of lma.sides) {
      const q = sideQuantities(lma.state, side, bare);
      expect(q.p).toBe(0);
      expect(q.a).toBe(0);
    }
    expect(Number.isFinite(evaluate(state, sides[0]!, noVc))).toBe(true);
  });

  it('a is 0 when the side has no unbroken personnel on the map; broken, eliminated and off-map units do not count', () => {
    const { engine, state, sides } = play('lma-6', 90);
    const side = sides.find((x) => sideQuantities(state, x, engine).a > 0)!;
    const full = sideQuantities(state, side, engine).a;
    const mine = personnelOf(engine, state, side);
    expect(mine.length).toBeGreaterThan(2);
    // One unit eliminated and one broken: the mean runs over the rest, so it changes only if it was counted.
    const rest = thaw(state);
    rest.pieces[mine[0]!.id]!.loc = { kind: 'eliminated' } as never;
    rest.pieces[mine[1]!.id]!.tags['broken'] = true;
    const reference = thaw(state);
    delete reference.pieces[mine[0]!.id];
    delete reference.pieces[mine[1]!.id];
    expect(sideQuantities(rest, side, engine).a).toBe(sideQuantities(reference, side, engine).a);
    // Everyone broken: a is 0.
    const broken = thaw(state);
    for (const p of mine) broken.pieces[p.id]!.tags['broken'] = true;
    expect(full).toBeGreaterThan(0);
    expect(sideQuantities(broken, side, engine).a).toBe(0);
    // Everyone eliminated: a is 0 too.
    const dead = thaw(state);
    for (const p of mine) dead.pieces[p.id]!.loc = { kind: 'eliminated' } as never;
    expect(sideQuantities(dead, side, engine).a).toBe(0);
    // The side without unbroken units is valued minus the opponent's quantity on A.
    const opp = sides.find((x) => x !== side)!;
    expect(evaluationTerms(broken, side, engine).A).toBe(0 - sideQuantities(broken, opp, engine).a);
  });

  it('guns, vehicles, weapons and markers are not personnel: moving them onto the target hex changes nothing', () => {
    const { engine, state, sides } = play('sk-s28', 120);
    const st = statics(engine.env(state));
    let tested = 0;
    for (const side of sides) {
      const before = sideQuantities(state, side, engine).a;
      const nonPersons = Object.values(state.pieces).filter((p) => p.side === side && !isPersonnelDef(st.counters[p.defId]!));
      expect(nonPersons.length).toBeGreaterThan(0);
      const moved = thaw(state);
      const onMap = personnelOf(engine, state, side)[0];
      if (!onMap) continue;
      tested++;
      const anyHex = onMap.loc as { hex: HexId };
      // Park every non-person right on a personnel hex (distance 0 to some unit) and on the first map hex.
      for (const p of nonPersons) moved.pieces[p.id]!.loc = { kind: 'hex', hex: anyHex.hex } as never;
      expect(sideQuantities(moved, side, engine).a).toBe(before);
    }
    expect(tested).toBeGreaterThan(0);
  });

  it('the first version is retained as evaluateProgress: own progress minus the opponent, on every state the old tests used', () => {
    for (const id of ['sk-s7', 'sk-s31', 'lma-6']) {
      for (const n of [0, 25, 60, 100]) {
        const { engine, state, sides } = play(id, n);
        const [a, b] = sides as [SideId, SideId];
        const view = redactState(engine, state, a);
        const env = engine.env(view);
        for (const [me, you] of [[a, b], [b, a]] as [SideId, SideId][]) {
          const expected = Math.min(1, Math.max(-1, progressOf(buildGoalTree(env, me)) - progressOf(buildGoalTree(env, you))));
          expect(evaluateProgress(view, me, engine)).toBe(expected);
          expect(evaluationTerms(view, me, engine).P).toBe(progressOf(buildGoalTree(env, me)) - progressOf(buildGoalTree(env, you)));
        }
      }
    }
  });

  it('evaluateProgress keeps the terminal values', () => {
    const { engine, state, sides } = play('sk-s7', 0);
    const [a, b] = sides as [SideId, SideId];
    const done = (winner: SideId | null): GameState => ({ ...state, result: { winner, reason: 'test' } });
    expect([evaluateProgress(done(a), a, engine), evaluateProgress(done(a), b, engine), evaluateProgress(done(null), a, engine)]).toEqual([1, -1, 0]);
  });

  it('evaluate is antisymmetric on every search scenario, not only the three of the first version', () => {
    for (const id of SEARCH_SCENARIOS) {
      const { engine, state, sides } = play(id, 30);
      if (state.result) continue;
      const [a, b] = sides as [SideId, SideId];
      const view = redactState(engine, state, a);
      expect(evaluate(view, a, engine) + evaluate(view, b, engine)).toBe(0);
      expect(Math.abs(evaluate(view, a, engine))).toBeLessThanOrEqual(1);
    }
  });

  it('an evaluation of a position with casualties is bit-identical on repeat and does not mutate the view', () => {
    const { engine, state: s0, sides } = play('sk-s31', 40);
    const state = withLosses(engine, s0, sides[1]!, 2);
    const before = structuredClone(state);
    const first = evaluate(state, sides[0]!, engine);
    evaluate(state, sides[1]!, engine);
    sideQuantities(state, sides[0]!, engine);
    expect(Object.is(first, evaluate(state, sides[0]!, engine))).toBe(true);
    expect(state).toEqual(before);
  });
});

describe('[EVL-002] evaluation purity', () => {
  it('same input twice, with other evaluations in between, is bit-identical and leaves the view unchanged', () => {
    const { engine, state, sides } = play('sk-s7', 40);
    const [a, b] = sides as [SideId, SideId];
    const view = redactState(engine, state, a);
    const before = structuredClone(view);
    const first = evaluate(view, a, engine);
    evaluate(view, b, engine);
    const other = play('lma-6', 30);
    evaluate(redactState(other.engine, other.state, other.sides[1]!), other.sides[1]!, other.engine);
    const second = evaluate(view, a, engine);
    expect(Object.is(first, second)).toBe(true);
    expect(view).toEqual(before);
  });

  it('does not mutate a frozen engine state either (and returns the same value as on its redacted view)', () => {
    const { engine, state, sides } = play('sk-s7', 40);
    // `engine.submit` output is immer-frozen; a write by `evaluate` would throw in strict mode or leave a diff.
    expect(Object.isFrozen(state)).toBe(true);
    const before = structuredClone(state);
    const v = evaluate(state, sides[0]!, engine);
    expect(Object.isFrozen(state)).toBe(true);
    expect(state).toEqual(before);
    expect(Object.is(v, evaluate(redactState(engine, state, sides[0]!), sides[0]!, engine))).toBe(true);
  });
});
