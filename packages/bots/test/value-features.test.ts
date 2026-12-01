import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { redactState, squadEquivalentsLost, statics } from '@asl/rules';
import type { Engine, GameState, SideId } from '@asl/engine';
import { rngFor } from '../src';
import { evaluationTerms, initialSquadEquivalents, sideQuantities } from '../src/search/eval';
import { SEARCH_SCENARIOS } from '../src/search/scenarios';
import { scenarioAttacker, VALUE_FEATURE_NAMES, valueFeatures } from '../src/search/value';
import { attackerOf } from './harness';

/** Plays `n` decisions (or to the end) with the seeded random driver. */
function play(id: string, n: number, seed = 'val'): { engine: Engine; state: GameState; sides: SideId[] } {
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

const at = (x: number[], name: string): number => x[VALUE_FEATURE_NAMES.indexOf(name)]!;

describe('[VAL-001] feature names', () => {
  it('[VAL-001] the names are the 11 numeric features then the 14 scenario one-hot entries, in the order of SEARCH_SCENARIOS', () => {
    expect(VALUE_FEATURE_NAMES).toEqual([
      'P', 'M', 'A', 'pAtt', 'lAtt', 'aAtt', 'pDef', 'lDef', 'aDef', 'turnFrac', 'seShareAtt',
      ...SEARCH_SCENARIOS.map((id) => 'scn:' + id),
    ]);
    expect(VALUE_FEATURE_NAMES).toHaveLength(25);
    expect(new Set(VALUE_FEATURE_NAMES).size).toBe(25);
  });
});

describe('[VAL-001] feature vector', () => {
  it('[VAL-001] fixed order and finiteness: the vector has one finite entry per name on non-terminal views of every search scenario', () => {
    for (const id of SEARCH_SCENARIOS) {
      for (const n of [0, 30]) {
        const { engine, state, sides } = play(id, n);
        if (state.result) continue;
        const x = valueFeatures(redactState(engine, state, sides[0]!), sides[0]!, engine);
        expect(x).toHaveLength(VALUE_FEATURE_NAMES.length);
        for (const v of x) expect(Number.isFinite(v)).toBe(true);
      }
    }
  }, 60_000);

  it('[VAL-001] attacker point of view: the two vectors for the two seats are identical', () => {
    for (const [id, n] of [['sk-s7', 40], ['sk-s31', 25], ['lma-6', 60]] as [string, number][]) {
      const { engine, state, sides } = play(id, n);
      const [a, b] = sides as [SideId, SideId];
      const view = redactState(engine, state, a);
      expect(valueFeatures(view, a, engine)).toEqual(valueFeatures(view, b, engine));
    }
  });

  it('[VAL-001] the attacker is the scenario attacker (fixed), the defender the other seat', () => {
    const { engine, state, sides } = play('sk-s7', 40);
    const att = attackerOf(scenarioById('sk-s7')!);
    const def = sides.find((s) => s !== att)!;
    const x = valueFeatures(state, def, engine);
    const qa = sideQuantities(state, att, engine);
    const qd = sideQuantities(state, def, engine);
    expect([at(x, 'pAtt'), at(x, 'lAtt'), at(x, 'aAtt')]).toEqual([qa.p, qa.l, qa.a]);
    expect([at(x, 'pDef'), at(x, 'lDef'), at(x, 'aDef')]).toEqual([qd.p, qd.l, qd.a]);
  });

  it('[VAL-001] scenario group: exactly the sk-s7 one-hot entry is 1 in sk-s7, all one-hot entries are 0 in a scenario outside the 14', () => {
    const onehot = (x: number[]): number[] => x.filter((_, i) => VALUE_FEATURE_NAMES[i]!.startsWith('scn:'));
    const s7 = play('sk-s7', 10);
    const x7 = valueFeatures(s7.state, s7.sides[0]!, s7.engine);
    expect(at(x7, 'scn:sk-s7')).toBe(1);
    expect(onehot(x7).reduce((s, v) => s + v, 0)).toBe(1);
    expect(onehot(x7)).toHaveLength(SEARCH_SCENARIOS.length);
    const out = play('lma-4', 10);
    expect(SEARCH_SCENARIOS).not.toContain('lma-4');
    const xo = valueFeatures(out.state, out.sides[0]!, out.engine);
    expect(onehot(xo)).toEqual(new Array(SEARCH_SCENARIOS.length).fill(0));
  });

  it('[VAL-001] terms of the first evaluation: P, M, A equal evaluationTerms for the attacker', () => {
    for (const [id, n] of [['sk-s7', 40], ['sk-s31', 25], ['lma-6', 60], ['sk-s28', 30]] as [string, number][]) {
      const { engine, state, sides } = play(id, n);
      const x = valueFeatures(state, sides[0]!, engine);
      const t = evaluationTerms(state, attackerOf(scenarioById(id)!), engine);
      expect([at(x, 'P'), at(x, 'M'), at(x, 'A')]).toEqual([t.P, t.M, t.A]);
    }
  });

  it('[VAL-001] turnFrac is the turn over the last turn of the scenario, clipped to [0, 1], and 0 without a turn limit', () => {
    const { engine, state, sides } = play('sk-s7', 40);
    const turns = statics(engine.env(state)).scenario.turns;
    expect(turns).toBeGreaterThan(0);
    const x = valueFeatures({ ...state, turn: 2 }, sides[0]!, engine);
    expect(at(x, 'turnFrac')).toBe(2 / turns);
    expect(at(valueFeatures({ ...state, turn: turns + 5 }, sides[0]!, engine), 'turnFrac')).toBe(1);
    expect(at(valueFeatures({ ...state, turn: 0 }, sides[0]!, engine), 'turnFrac')).toBe(0);
    const open = {
      env: (v: GameState) => {
        const e = engine.env(v);
        return { ...e, statics: { ...statics(e), scenario: { ...statics(e).scenario, turns: 0 } } };
      },
    } as unknown as Engine;
    expect(at(valueFeatures(state, sides[0]!, open), 'turnFrac')).toBe(0);
  });

  it('[VAL-001] seShareAtt is the attacker remaining squad equivalents over both sides remaining, 0.5 when the sum is 0', () => {
    const { engine, state, sides } = play('sk-s31', 40);
    const att = attackerOf(scenarioById('sk-s31')!);
    const def = sides.find((s) => s !== att)!;
    const env = engine.env(state);
    const ra = initialSquadEquivalents(env, att) - squadEquivalentsLost(env, att);
    const rd = initialSquadEquivalents(env, def) - squadEquivalentsLost(env, def);
    expect(ra + rd).toBeGreaterThan(0);
    expect(at(valueFeatures(state, att, engine), 'seShareAtt')).toBe(ra / (ra + rd));
    // No force at all: both sums are 0.
    const empty = {
      env: (v: GameState) => {
        const e = engine.env(v);
        return { ...e, statics: { ...statics(e), scenario: { ...statics(e).scenario, forces: [] } } };
      },
    } as unknown as Engine;
    expect(at(valueFeatures(state, att, empty), 'seShareAtt')).toBe(0.5);
  });

  it('[VAL-001] does not mutate the view and is bit-identical on repeat', () => {
    const { engine, state, sides } = play('sk-s7', 40);
    const before = structuredClone(state);
    const first = valueFeatures(state, sides[0]!, engine);
    valueFeatures(state, sides[1]!, engine);
    expect(valueFeatures(state, sides[0]!, engine)).toEqual(first);
    expect(state).toEqual(before);
  });

  it('[VAL-001] the same scenario at states with different movers (view.attacker) gives the same feature vector, for either side', () => {
    for (const id of ['sk-s7', 'sk-s31', 'lma-6']) {
      const movers = new Map<string, { engine: Engine; state: GameState }>();
      for (let n = 0; n <= 400 && movers.size < 2; n += 10) {
        const g = play(id, n);
        if (!g.state.result) movers.set(g.state.attacker, g);
      }
      expect(movers.size).toBe(2);
      const [g1, g2] = [...movers.values()];
      const att = scenarioAttacker(statics(g1!.engine.env(g1!.state)).scenario);
      // Positions are not equal, so compare what must not depend on the mover: the attacker columns equal the scenario attacker's quantities.
      for (const g of [g1!, g2!]) {
        const x = valueFeatures(g.state, g.state.attacker, g.engine);
        const q = sideQuantities(g.state, att, g.engine);
        expect([at(x, 'pAtt'), at(x, 'lAtt'), at(x, 'aAtt')]).toEqual([q.p, q.l, q.a]);
        const t = evaluationTerms(g.state, att, g.engine);
        expect([at(x, 'P'), at(x, 'M'), at(x, 'A')]).toEqual([t.P, t.M, t.A]);
        // The same state with the mover flipped (only the Player Turn seat differs) gives the same vector.
        const flipped = { ...g.state, attacker: g.state.sides.find((s) => s !== g.state.attacker)! };
        expect(valueFeatures(flipped, flipped.attacker, g.engine)).toEqual(x);
        expect(valueFeatures(flipped, g.state.attacker, g.engine)).toEqual(x);
      }
    }
  });
});

describe('[VAL-001] scenarioAttacker', () => {
  it('[VAL-001] equals the harness attackerOf (first victory condition side, else firstSide) for all 14 search scenarios and one outside them', () => {
    for (const id of [...SEARCH_SCENARIOS, 'lma-4']) {
      const { engine, state } = play(id, 0);
      const sc = scenarioById(id)!;
      expect(scenarioAttacker(statics(engine.env(state)).scenario)).toBe(attackerOf(sc));
    }
  });

  it('[VAL-001] without a side-carrying victory condition it is firstSide', () => {
    const { engine, state } = play('sk-s7', 0);
    const sc = statics(engine.env(state)).scenario;
    expect(scenarioAttacker({ ...sc, victory: [] })).toBe(sc.firstSide);
  });
});
