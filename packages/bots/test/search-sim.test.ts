import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { redactState } from '@asl/rules';
import { Engine, rollDie, seedRng } from '@asl/engine';
import type { Action, GameState, SideId } from '@asl/engine';
import { rngFor } from '../src';
import type { BotInit } from '../src';
import { createHeuristic2Policy } from '../src/heuristic2/policy';
import { mergeParams2 } from '../src/heuristic2/params';
import type { Heuristic2Params } from '../src/heuristic2/params';
import { evaluate } from '../src/search/eval';
import { rolloutSeed, seededView } from '../src/search/seeds';
import { createSlicer, rollout, simulateRollout } from '../src/search/sim';
import type { RolloutSpec, SimStats } from '../src/search/sim';

// rngFor calls through; it is wrapped only to see which tie-break streams a rollout builds.
vi.mock('../src/util', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/util')>();
  return { ...actual, rngFor: vi.fn(actual.rngFor) };
});

afterEach(() => vi.restoreAllMocks());

interface Start {
  init: BotInit;
  /** The redacted view of `init.side` at the first decision of one of its Player Turns. */
  view: GameState;
}

const dflt = mergeParams2();

/** Plays H2 against H2 on the true state until the first state of the `nth` (1-based) Player Turn of `seat`. */
function startOf(id: string, which: 'attacker' | 'defender', nth = 1): Start {
  const sc = scenarioById(id)!;
  const sides = sc.sides.map((s) => s.side);
  const seat = which === 'attacker' ? sc.firstSide : sides.find((s) => s !== sc.firstSide)!;
  const seed = 'sim-test';
  const { engine, state: s0 } = newGame(sc, seed, { los: 'grid' });
  const policies = new Map<SideId, (req: { view: GameState; legal: Action[]; rand: () => number; signal: AbortSignal }) => Action>();
  const rands = new Map<SideId, () => number>();
  for (const side of sides) {
    policies.set(side, createHeuristic2Policy({ scenario: sc, side, engine, seed }, dflt));
    rands.set(side, rngFor(seed, side, 'sim-test'));
  }
  let state = s0;
  let seen = 0;
  let key = '';
  for (let i = 0; i < 6000 && !state.result; i++) {
    if (state.phase !== 'setup' && `${state.turn}|${state.attacker}` !== key) {
      key = `${state.turn}|${state.attacker}`;
      if (state.attacker === seat && ++seen === nth) break;
    }
    const owner = engine.currentDecision(state)!.owner;
    const legal = engine.legalActions(state, owner);
    state = engine.submit(state, policies.get(owner)!({ view: state, legal, rand: rands.get(owner)!, signal: new AbortController().signal })).state;
  }
  expect(state.attacker).toBe(seat);
  return { init: { scenario: sc, side: seat, engine, seed }, view: redactState(engine, state, seat) };
}

/**
 * Plays by hand what a rollout without a second preset plays: H2 with `seatOver` on the seat and the DEFAULT H2 on the other
 * side, on an unfrozen engine, from the rollout-seeded view, until the `boundaries`-th Player Turn change. With `second`, the
 * seat gets a new policy with `second.over` at the `second.at`-th change (and a new tie-break stream when `restartStream`).
 */
function manualPlay(
  s: Start,
  seatOver: Partial<Heuristic2Params>,
  boundaries: number,
  second?: { over: Partial<Heuristic2Params>; at: number; restartStream: boolean },
  searchIndex = 0,
  rolloutIndex = 0,
): GameState {
  const sim = new Engine(s.init.engine.ruleset, s.init.engine.statics, { unfrozen: true });
  const seat = s.init.side;
  const seed = rolloutSeed(s.init.seed, seat, searchIndex, rolloutIndex);
  const other = s.init.scenario.sides.map((x) => x.side).find((x) => x !== seat)!;
  const pol = new Map([
    [seat, createHeuristic2Policy({ ...s.init, engine: sim }, mergeParams2(seatOver))],
    [other, createHeuristic2Policy({ ...s.init, engine: sim, side: other }, dflt)],
  ]);
  const rand = new Map([
    [seat, rngFor(seed, seat, 'h2-rollout')],
    [other, rngFor(seed, other, 'h2-rollout')],
  ]);
  let state: GameState = { ...s.view, rng: seedRng(seed) };
  let changes = 0;
  let key = `${state.turn}|${state.attacker}`;
  while (!state.result) {
    const k = `${state.turn}|${state.attacker}`;
    if (k !== key) {
      key = k;
      if (++changes === boundaries) break;
      if (second && changes === second.at) {
        pol.set(seat, createHeuristic2Policy({ ...s.init, engine: sim }, mergeParams2(second.over)));
        if (second.restartStream) rand.set(seat, rngFor(seed, seat, 'h2-rollout'));
      }
    }
    const owner = sim.currentDecision(state)!.owner;
    const legal = sim.legalActions(state, owner);
    state = sim.submit(state, pol.get(owner)!({ view: state, legal, rand: rand.get(owner)!, signal: new AbortController().signal })).state;
  }
  return state;
}

const spec = (s: Start, over: Partial<RolloutSpec> = {}): RolloutSpec => ({
  init: s.init,
  view: s.view,
  base: {},
  preset: {},
  opponentTurns: 1,
  searchIndex: 0,
  rolloutIndex: 0,
  ...over,
});

const freshStats = (): SimStats => ({ rollouts: 0, actions: 0, wallMs: 0, truncated: 0 });

/** A clock that advances `step` ms on every reading. */
const stepClock = (step: number): (() => number) => {
  let t = 0;
  return () => (t += step);
};

describe('[SRC-003] rollout seed', () => {
  it('is a pure function of match seed, seat, search index and rollout index', () => {
    const base = rolloutSeed('m1', 'german', 2, 3);
    expect(rolloutSeed('m1', 'german', 2, 3)).toBe(base);
    expect(new Set([base, rolloutSeed('m2', 'german', 2, 3), rolloutSeed('m1', 'russian', 2, 3), rolloutSeed('m1', 'german', 3, 3), rolloutSeed('m1', 'german', 2, 4)]).size).toBe(5);
  });

  it('does not confuse index pairs or seeds that contain the separator', () => {
    expect(rolloutSeed('m', 's', 1, 23)).not.toBe(rolloutSeed('m', 's', 12, 3));
    expect(rolloutSeed('m|s', 'x', 1, 1)).not.toBe(rolloutSeed('m', 's|x', 1, 1));
  });

  it('never carries the antithetic marker of a match seed over (the rollout dice are not mirrored)', () => {
    expect(seedRng(rolloutSeed('m!mirror', 'a', 0, 0)).mirror).toBeUndefined();
  });

  it('seeds a fresh generator on the view and never keeps the constant view generator', () => {
    const s = startOf('sk-s7', 'attacker');
    const key = [s.init.seed, s.init.side, 0, 3] as const;
    const v = seededView(s.view, ...key);
    expect(v.rng).toEqual(seedRng(rolloutSeed(...key)));
    expect(v.rng).not.toEqual(s.view.rng);
    expect(v).not.toBe(s.view);
    expect({ ...v, rng: s.view.rng }).toEqual(s.view);
  });

  it('Common random numbers: two macro-actions at rollout index 3 start from the same generator state, index 4 differs', () => {
    const s = startOf('sk-s7', 'attacker');
    const a = seededView(s.view, s.init.seed, s.init.side, 5, 3);
    const b = seededView(s.view, s.init.seed, s.init.side, 5, 3);
    expect(a.rng).toEqual(b.rng);
    expect(seededView(s.view, s.init.seed, s.init.side, 5, 4).rng).not.toEqual(a.rng);
  });

  it('Rollouts diverge: different rollout indices give different dice sequences, equal seeds repeat them', () => {
    const dice = (i: number): number[] => {
      let rng = seedRng(rolloutSeed('m', 'a', 0, i));
      const out: number[] = [];
      for (let k = 0; k < 24; k++) {
        const [d, next] = rollDie(rng);
        out.push(d);
        rng = next;
      }
      return out;
    };
    expect(dice(0)).not.toEqual(dice(1));
    expect(dice(1)).toEqual(dice(1));
  });
});

describe('[SRC-003][SRC-002] rollout from a view', () => {
  it('two rollouts from one view: different rollout indices end in different states, equal indices repeat bit for bit', async () => {
    const s = startOf('sk-s7', 'attacker');
    const r0 = await simulateRollout(spec(s, { rolloutIndex: 0 }), { sliceMs: 0 });
    const r1 = await simulateRollout(spec(s, { rolloutIndex: 1 }), { sliceMs: 0 });
    const r0b = await simulateRollout(spec(s, { rolloutIndex: 0 }), { sliceMs: 0 });
    expect(r0.final.rng).not.toEqual(r1.final.rng);
    expect(r0.final).toEqual(r0b.final);
    expect(Object.is(r0.value, r0b.value)).toBe(true);
  });

  it('[SRC-002] Reproducible decision: the same rollout twice gives the same value, a rollout in between changes nothing', async () => {
    const s = startOf('sk-s7', 'attacker');
    const first = await rollout(spec(s), { sliceMs: 0 });
    await rollout(spec(s, { rolloutIndex: 7, preset: { maxActionsPerPhase: 1 } }), { sliceMs: 0 });
    const again = await rollout(spec(s), { sliceMs: 0 });
    expect(Object.is(first, again)).toBe(true);
  });

  it('the view the rollout starts from is not changed (it is immutable)', async () => {
    const s = startOf('sk-s7', 'attacker');
    const before = structuredClone(s.view);
    const pieces = s.view.pieces;
    const rng = s.view.rng;
    await rollout(spec(s), { sliceMs: 0 });
    expect(s.view).toEqual(before);
    expect(s.view.pieces).toBe(pieces);
    expect(s.view.rng).toBe(rng);
  });

  it('[SRC-002] uses neither Math.random nor the wall clock in the decision path', () => {
    for (const f of ['sim.ts', 'seeds.ts']) {
      const src = readFileSync(new URL(`../src/search/${f}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      expect(src).not.toMatch(/Math\.random|Date\.now|new Date\(/);
    }
    const sim = readFileSync(new URL('../src/search/sim.ts', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    // The clock appears once, as the default of the injectable clock that only decides when to yield.
    expect(sim.match(/performance\.now/g)?.length).toBe(1);
  });
});

describe('[SRC-006] truncation and seats', () => {
  it('stops at the first state after the rest of the own Player Turn with opponentTurns 0 and after one opponent Player Turn with 1', async () => {
    const s = startOf('sk-s7', 'attacker');
    const stats0 = freshStats();
    const stats1 = freshStats();
    const own = await simulateRollout(spec(s, { opponentTurns: 0 }), { sliceMs: 0, stats: stats0 });
    const one = await simulateRollout(spec(s, { opponentTurns: 1 }), { sliceMs: 0, stats: stats1 });
    expect(own.final.result).toBeNull();
    expect(one.final.result).toBeNull();
    // After the own Player Turn it is the opponent's turn to move, after the opponent's it is the seat's again.
    expect(own.final.attacker).not.toBe(s.init.side);
    expect(one.final.attacker).toBe(s.init.side);
    expect(one.final.turn).toBe(s.view.turn + 1);
    expect(stats1.actions).toBeGreaterThan(stats0.actions);
    // Truncated at a Player Turn boundary: the first decision of that turn, nothing of it played.
    expect(own.final.phase).toBe('RPh');
    expect(one.final.phase).toBe('RPh');
  });

  it('depth 2 plays a second own Player Turn with the second preset and then again opponentTurns opponent turns', async () => {
    const s = startOf('sk-s7', 'attacker');
    const d1 = await simulateRollout(spec(s), { sliceMs: 0 });
    const stats = freshStats();
    const d2 = await simulateRollout(spec(s, { preset2: {} }), { sliceMs: 0, stats });
    expect(d2.final.result).toBeNull();
    expect(d2.final.attacker).toBe(s.init.side);
    expect(d2.final.turn).toBe(d1.final.turn + 1);
    // The second preset really drives the second own Player Turn: a loop cap of 1 action per phase plays far fewer actions.
    const capped = freshStats();
    await simulateRollout(spec(s, { preset2: { maxActionsPerPhase: 1 } }), { sliceMs: 0, stats: capped });
    expect(capped.actions).toBeLessThan(stats.actions);
  });

  it('depth 2 needs at least one opponent Player Turn per segment', async () => {
    const s = startOf('sk-s7', 'attacker');
    await expect(rollout(spec(s, { opponentTurns: 0, preset2: {} }), { sliceMs: 0 })).rejects.toThrow(/opponentTurns/);
  });

  it('a view of the opponent turn is refused (the rollout starts in a Player Turn of the seat)', async () => {
    const s = startOf('sk-s7', 'attacker');
    await expect(rollout(spec({ ...s, view: { ...s.view, attacker: 'someone-else' } }), { sliceMs: 0 })).rejects.toThrow(/Player Turn/);
  });

  it('a finished view plays nothing and is valued from the engine outcome', async () => {
    const s = startOf('sk-s7', 'attacker');
    const stats = freshStats();
    const won = { ...s.view, result: { winner: s.init.side, reason: 'test' } };
    expect(await rollout(spec(s, { view: won }), { sliceMs: 0, stats })).toBe(1);
    expect(stats.actions).toBe(0);
    expect(stats.rollouts).toBe(1);
  });

  it('seat symmetry: the rollout works as attacker and as defender, and values the position for its own seat', async () => {
    for (const which of ['attacker', 'defender'] as const) {
      const s = startOf('sk-s7', which);
      const r = await simulateRollout(spec(s), { sliceMs: 0 });
      const other = s.init.scenario.sides.map((x) => x.side).find((x) => x !== s.init.side)!;
      expect(r.final.result).toBeNull();
      expect(r.value).toBe(evaluate(r.final, s.init.side, s.init.engine));
      expect(r.value + evaluate(r.final, other, s.init.engine)).toBe(0);
      expect(Math.abs(r.value)).toBeLessThanOrEqual(1);
    }
  });

  it('works in another search scenario as the defender', async () => {
    const s = startOf('lma-6', 'defender');
    const v = await rollout(spec(s), { sliceMs: 0 });
    expect(Math.abs(v)).toBeLessThanOrEqual(1);
  });

  for (const which of ['attacker', 'defender'] as const) it(`plays plain H2 on both seats as the ${which}: the seat with base + preset, the opponent at the DEFAULT parameters (matches a manual play)`, async () => {
    const s = startOf('sk-s7', which);
    const cap = { maxActionsPerPhase: 1 };
    const manual = (seatOver: Partial<Heuristic2Params>): GameState => manualPlay(s, seatOver, 2);
    const viaBase = await simulateRollout(spec(s, { base: cap }), { sliceMs: 0 });
    const viaPreset = await simulateRollout(spec(s, { preset: cap }), { sliceMs: 0 });
    const plain = await simulateRollout(spec(s), { sliceMs: 0 });
    expect(viaBase.final).toEqual(manual(cap));
    expect(viaPreset.final).toEqual(manual(cap));
    expect(plain.final).toEqual(manual({}));
    // The cap changes play, so the comparisons above are not vacuous.
    expect(manual(cap)).not.toEqual(manual({}));
  });

  it('legal actions come from the simulated state, never from the true state', async () => {
    const s = startOf('sk-s7', 'attacker');
    const calls: GameState[] = [];
    const orig = Engine.prototype.legalActions;
    vi.spyOn(Engine.prototype, 'legalActions').mockImplementation(function (this: Engine, state: GameState, side: string, types?: readonly string[]) {
      calls.push(state);
      return orig.call(this, state, side, types);
    });
    const stats = freshStats();
    await rollout(spec(s), { sliceMs: 0, stats });
    expect(calls.length).toBe(stats.actions);
    expect(calls[0]!.rng).toEqual(seedRng(rolloutSeed(s.init.seed, s.init.side, 0, 0)));
    expect(new Set(calls).size).toBe(calls.length);
    expect(calls.includes(s.view)).toBe(false);
  });

  it('plays on an engine that does not deep-freeze (the states it creates are not frozen)', async () => {
    const s = startOf('sk-s7', 'attacker');
    const r = await simulateRollout(spec(s, { opponentTurns: 0 }), { sliceMs: 0 });
    expect(Object.isFrozen(r.final.pieces)).toBe(false);
  });

  it('a rollout stops at its action cap and values the position it reached', async () => {
    const s = startOf('sk-s7', 'attacker');
    const stats = freshStats();
    const r = await simulateRollout(spec(s, { maxActions: 3 }), { sliceMs: 0, stats });
    expect(stats.actions).toBe(3);
    expect(r.value).toBe(evaluate(r.final, s.init.side, s.init.engine));
  });
});

describe('[SRC-006] truncated rollouts are reported', () => {
  it('a rollout that reaches its Player Turn boundary, or a finished game, is not truncated', async () => {
    const s = startOf('sk-s7', 'attacker');
    const stats = freshStats();
    const r = await simulateRollout(spec(s), { sliceMs: 0, stats });
    expect(r.truncated).toBeNull();
    const won = { ...s.view, result: { winner: s.init.side, reason: 'test' } };
    expect((await simulateRollout(spec(s, { view: won }), { sliceMs: 0, stats })).truncated).toBeNull();
    expect(stats.rollouts).toBe(2);
    expect(stats.truncated).toBe(0);
  });

  it('the action cap is reported as `maxActions` and counted; the value is still the one of the position reached', async () => {
    const s = startOf('sk-s7', 'attacker');
    const stats = freshStats();
    const r = await simulateRollout(spec(s, { maxActions: 3 }), { sliceMs: 0, stats });
    expect(r.truncated).toBe('maxActions');
    expect(r.value).toBe(evaluate(r.final, s.init.side, s.init.engine));
    await simulateRollout(spec(s, { maxActions: 4, rolloutIndex: 1 }), { sliceMs: 0, stats });
    expect(stats.truncated).toBe(2);
    expect(stats.rollouts).toBe(2);
  });

  it('a cap that equals the number of actions the rollout needs is not a truncation', async () => {
    const s = startOf('sk-s7', 'attacker');
    const stats = freshStats();
    const full = await simulateRollout(spec(s), { sliceMs: 0, stats });
    const exact = await simulateRollout(spec(s, { maxActions: stats.actions }), { sliceMs: 0 });
    expect(exact.truncated).toBeNull();
    expect(exact.final).toEqual(full.final);
    expect((await simulateRollout(spec(s, { maxActions: stats.actions - 1 }), { sliceMs: 0 })).truncated).toBe('maxActions');
  });

  it('a position without a decision is reported as `noDecision`', async () => {
    const s = startOf('sk-s7', 'attacker');
    const orig = Engine.prototype.currentDecision;
    let calls = 0;
    vi.spyOn(Engine.prototype, 'currentDecision').mockImplementation(function (this: Engine, state: GameState) {
      return ++calls > 4 ? undefined : orig.call(this, state);
    });
    const stats = freshStats();
    const r = await simulateRollout(spec(s), { sliceMs: 0, stats });
    expect(r.truncated).toBe('noDecision');
    expect(stats.actions).toBeGreaterThan(0);
    expect(stats.actions).toBeLessThan(40);
    expect(stats.truncated).toBe(1);
  });

  it('a decision without legal actions is reported as `noLegalActions`', async () => {
    const s = startOf('sk-s7', 'attacker');
    const orig = Engine.prototype.legalActions;
    let calls = 0;
    vi.spyOn(Engine.prototype, 'legalActions').mockImplementation(function (this: Engine, state: GameState, side: string, types?: readonly string[]) {
      return ++calls > 4 ? [] : orig.call(this, state, side, types);
    });
    const stats = freshStats();
    const r = await simulateRollout(spec(s), { sliceMs: 0, stats });
    expect(r.truncated).toBe('noLegalActions');
    expect(stats.actions).toBe(4);
    expect(stats.truncated).toBe(1);
  });
});

describe('[SRC-003] macro-actions at one rollout index', () => {
  it('Common random numbers: rollouts of different presets at the same rollout index start from the same dice and the same state, another index does not', async () => {
    const s = startOf('sk-s7', 'attacker');
    const firstState = async (over: Partial<RolloutSpec>): Promise<GameState> => {
      const calls: GameState[] = [];
      const orig = Engine.prototype.legalActions;
      const spy = vi.spyOn(Engine.prototype, 'legalActions').mockImplementation(function (this: Engine, state: GameState, side: string, types?: readonly string[]) {
        calls.push(state);
        return orig.call(this, state, side, types);
      });
      await simulateRollout(spec(s, { opponentTurns: 0, maxActions: 1, ...over }), { sliceMs: 0 });
      spy.mockRestore();
      return calls[0]!;
    };
    const a = await firstState({ preset: {}, rolloutIndex: 4 });
    const b = await firstState({ preset: { maxActionsPerPhase: 1, wPathExposure: 0 }, rolloutIndex: 4 });
    const c = await firstState({ preset: {}, rolloutIndex: 5 });
    expect(b).toEqual(a);
    expect(a).toEqual(seededView(s.view, s.init.seed, s.init.side, 0, 4));
    expect(c.rng).not.toEqual(a.rng);
    expect({ ...c, rng: a.rng }).toEqual(a);
  });
});

describe('[SRC-006] opponentTurns 2', () => {
  it('plays the own turn between the two opponent turns with the segment parameters and stops two game turns on', async () => {
    const s = startOf('sk-s7', 'attacker');
    const cap = { maxActionsPerPhase: 1 };
    const plain = await simulateRollout(spec(s, { opponentTurns: 2 }), { sliceMs: 0 });
    const capped = await simulateRollout(spec(s, { opponentTurns: 2, preset: cap }), { sliceMs: 0 });
    expect(plain.truncated).toBeNull();
    expect(plain.final.result).toBeNull();
    // Own turn, opponent turn, own turn, opponent turn, then the seat's turn again: two game turns later.
    expect(plain.final.attacker).toBe(s.init.side);
    expect(plain.final.turn).toBe(s.view.turn + 2);
    expect(plain.final.phase).toBe('RPh');
    expect(plain.final).toEqual(manualPlay(s, {}, 4));
    // The seat's second own turn is inside the same segment: its parameters are the first preset's, not the defaults.
    expect(capped.final).toEqual(manualPlay(s, cap, 4));
    expect(capped.final).not.toEqual(plain.final);
  });

  it('depth 2: the seat gets a new policy AND a restarted tie-break stream at its second segment, the opponent keeps both', async () => {
    const s = startOf('sk-s7', 'attacker');
    const cap = { maxActionsPerPhase: 1 };
    // Segment 1 plays the defaults, segment 2 the capped preset; a segment is two Player Turns, so the switch is at change 2.
    vi.mocked(rngFor).mockClear();
    const r = await simulateRollout(spec(s, { preset2: cap }), { sliceMs: 0 });
    const seed = rolloutSeed(s.init.seed, s.init.side, 0, 0);
    const other = s.init.scenario.sides.map((x) => x.side).find((x) => x !== s.init.side)!;
    const built = vi.mocked(rngFor).mock.calls.filter((c) => c[0] === seed && c[2] === 'h2-rollout').map((c) => c[1]);
    expect(built.filter((side) => side === s.init.side)).toHaveLength(2);
    expect(built.filter((side) => side === other)).toHaveLength(1);
    expect(r.final).toEqual(manualPlay(s, {}, 4, { over: cap, at: 2, restartStream: true }));
  });
});

describe('[SRC-009] cooperative time-slicing', () => {
  it('Same action with any slice length: the value does not depend on whether, or how often, the rollout yields', async () => {
    const s = startOf('sk-s7', 'attacker');
    const none = await simulateRollout(spec(s), { sliceMs: 0 });
    const never = await simulateRollout(spec(s), { sliceMs: Infinity });
    const slicer = createSlicer({ sliceMs: 30, now: stepClock(10) });
    const forced = await simulateRollout(spec(s), { slicer });
    const real = await simulateRollout(spec(s), { sliceMs: 30 });
    expect(slicer.yields).toBeGreaterThan(5);
    expect(never.final).toEqual(none.final);
    expect(forced.final).toEqual(none.final);
    expect(real.final).toEqual(none.final);
    expect(Object.is(forced.value, none.value)).toBe(true);
  });

  it('yields to the event loop when 30 ms of work have passed, and never when slicing is off', async () => {
    const s = startOf('sk-s7', 'attacker');
    let ran = false;
    setTimeout(() => (ran = true), 0);
    await rollout(spec(s, { opponentTurns: 0 }), { sliceMs: 0 });
    expect(ran).toBe(false);
    await rollout(spec(s, { opponentTurns: 0 }), { slicer: createSlicer({ sliceMs: 30, now: stepClock(31) }) });
    expect(ran).toBe(true);
  });

  it('counts the time since the last yield across rollouts that share a slicer', async () => {
    const s = startOf('sk-s7', 'attacker');
    const slicer = createSlicer({ sliceMs: 30, now: stepClock(1) });
    await rollout(spec(s, { opponentTurns: 0, maxActions: 5 }), { slicer });
    expect(slicer.yields).toBe(0);
    await rollout(spec(s, { opponentTurns: 0, maxActions: 40, rolloutIndex: 1 }), { slicer });
    expect(slicer.yields).toBeGreaterThan(0);
  });

  it('a shared slicer replaces the slice options: giving both is an error, not a silent choice', async () => {
    const s = startOf('sk-s7', 'attacker');
    const slicer = createSlicer({ sliceMs: 0 });
    const stats = freshStats();
    await expect(rollout(spec(s), { slicer, sliceMs: 30, stats })).rejects.toThrow(RangeError);
    await expect(rollout(spec(s), { slicer, sliceMs: 30, stats })).rejects.toThrow(/slicer.*sliceMs/);
    await expect(rollout(spec(s), { slicer, now: () => 0, stats })).rejects.toThrow(/slicer.*now/);
    await expect(rollout(spec(s), { slicer, signal: new AbortController().signal, stats })).rejects.toThrow(/slicer.*signal/);
    expect(stats.actions).toBe(0);
    expect((await simulateRollout(spec(s, { opponentTurns: 0 }), { slicer, stats })).truncated).toBeNull();
  });

  it('rejects an invalid slice length', () => {
    expect(() => createSlicer({ sliceMs: -1 })).toThrow(RangeError);
    expect(() => createSlicer({ sliceMs: Number.NaN })).toThrow(RangeError);
  });

  it('Abort: the rollout stops at the next yield after the signal fires and rejects with an AbortError', async () => {
    const s = startOf('sk-s7', 'attacker');
    const full = freshStats();
    await rollout(spec(s), { sliceMs: 0, stats: full });
    const ac = new AbortController();
    let t = 0;
    const now = (): number => {
      t += 10;
      if (t === 100) ac.abort();
      return t;
    };
    const stats = freshStats();
    const slicer = createSlicer({ sliceMs: 30, now, signal: ac.signal });
    const err = await rollout(spec(s), { slicer, stats }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('AbortError');
    // It stopped a few actions after the abort (the clock is read once per action and the yield happens at the next 30 ms mark).
    expect(stats.actions).toBeLessThan(full.actions);
    expect(stats.actions).toBeLessThanOrEqual(20);
    expect(stats.rollouts).toBe(0);
  });

  it('a signal that is already aborted stops at the first yield', async () => {
    const s = startOf('sk-s7', 'attacker');
    const ac = new AbortController();
    ac.abort();
    const stats = freshStats();
    const slicer = createSlicer({ sliceMs: 30, now: stepClock(31), signal: ac.signal });
    await expect(rollout(spec(s), { slicer, stats })).rejects.toMatchObject({ name: 'AbortError' });
    expect(stats.actions).toBe(1);
  });
});

describe('[SRC-007] instrumentation does not influence results', () => {
  it('counts rollouts, engine actions and wall milliseconds, and the values are identical with and without it', async () => {
    const s = startOf('sk-s7', 'attacker');
    const stats = freshStats();
    const a = await rollout(spec(s), { stats, slicer: createSlicer({ sliceMs: 0, now: stepClock(2) }) });
    await rollout(spec(s, { rolloutIndex: 1 }), { stats, slicer: createSlicer({ sliceMs: 0, now: stepClock(2) }) });
    const b = await rollout(spec(s), { sliceMs: 0 });
    expect(Object.is(a, b)).toBe(true);
    expect(stats.rollouts).toBe(2);
    expect(stats.actions).toBeGreaterThan(10);
    expect(stats.wallMs).toBeGreaterThan(0);
  });
});
