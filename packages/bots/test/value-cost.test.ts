import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { MIRROR, hashValue } from '@asl/engine';
import type { Action, Engine, GameState } from '@asl/engine';
import { rngFor } from '../src';
import { loadValueModel } from '../src/search/value';
import { attackerOf } from './harness';
import { modelJson } from './valueModelFixture';
import type { GateRecord } from '../eval/gate-extract';
import {
  COST_KEYS,
  COST_SCENARIOS,
  buildCostOutput,
  collectCostPositions,
  costKinds,
  parseCount,
  sampleCosts,
  spreadIndices,
  timeCalls,
  timeCallsAsync,
} from '../eval/value-cost';
import type { CostKind } from '../eval/value-cost';

/** A clock whose k-th reading is k * (k + 1) / 2: consecutive reads differ by 1, 2, 3, ... */
function triangularClock(): { clock: () => number; reads: () => number } {
  let k = 0;
  let t = 0;
  return {
    clock: () => {
      t += k++;
      return t;
    },
    reads: () => k,
  };
}

describe('[VEX-003] position selection', () => {
  it('[VEX-003] spreads k of n positions as floor(i * n / k): 100 positions, 40 wanted', () => {
    const idx = spreadIndices(100, 40);
    expect(idx).toHaveLength(40);
    expect(idx.slice(0, 5)).toEqual([0, 2, 5, 7, 10]);
    expect(idx[39]).toBe(97);
    expect(idx).toEqual(Array.from({ length: 40 }, (_, i) => Math.floor((i * 100) / 40)));
    expect(new Set(idx).size).toBe(40);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });

  it('[VEX-003] is deterministic', () => {
    expect(spreadIndices(37, 10)).toEqual(spreadIndices(37, 10));
  });

  it('[VEX-003] takes all positions, in order, when there are no more than wanted', () => {
    expect(spreadIndices(5, 40)).toEqual([0, 1, 2, 3, 4]);
    expect(spreadIndices(40, 40)).toEqual(Array.from({ length: 40 }, (_, i) => i));
    expect(spreadIndices(0, 40)).toEqual([]);
  });

  it('[VEX-003] a count that is not a positive integer is refused', () => {
    for (const bad of [0, -1, 1.5, NaN]) expect(() => spreadIndices(10, bad)).toThrow(/positive integer/);
  });
});

describe('[VEX-003] timing with an injected clock', () => {
  it('[VEX-003] timeCalls returns exactly `calls` samples, each the clock difference around ONE call', () => {
    const { clock, reads } = triangularClock();
    let ran = 0;
    const samples = timeCalls(() => ran++, 4, 0, clock);
    expect(samples).toEqual([1, 3, 5, 7]);
    expect(ran).toBe(4);
    expect(reads()).toBe(8);
  });

  it('[VEX-003] timeCalls runs `warmup` untimed calls once, before the timed ones, without reading the clock for them', () => {
    const log: string[] = [];
    let clockReads = 0;
    const clock = (): number => {
      log.push('clock');
      return clockReads++;
    };
    const samples = timeCalls(() => log.push('call'), 3, 2, clock);
    expect(samples).toHaveLength(3);
    expect(log.slice(0, 2)).toEqual(['call', 'call']);
    expect(log.slice(2)).toEqual(['clock', 'call', 'clock', 'clock', 'call', 'clock', 'clock', 'call', 'clock']);
  });

  it('[VEX-003] timeCallsAsync awaits each call inside its timing', async () => {
    let t = 0;
    const clock = (): number => t;
    const samples = await timeCallsAsync(
      async () => {
        await Promise.resolve();
        t += 10;
      },
      3,
      1,
      clock,
    );
    expect(samples).toEqual([10, 10, 10]);
  });

  it('[VEX-003] zero timed calls with a warmup is just a warmup', () => {
    let ran = 0;
    expect(timeCalls(() => ran++, 0, 3, () => 0)).toEqual([]);
    expect(ran).toBe(3);
  });
});

describe('[VEX-003] the sampler over fake kinds', () => {
  type P = { id: string };
  const positions: Record<string, P[]> = {
    a: [{ id: 'a0' }, { id: 'a1' }, { id: 'a2' }],
    b: [{ id: 'b0' }, { id: 'b1' }],
  };
  const fakeKinds = (seen: Record<string, string[]>, throwOn?: { key: string; id: string }): CostKind<P>[] =>
    COST_KEYS.map((key) => ({
      key,
      calls: key === 'rollout' ? 1 : 3,
      run: async (p: P) => {
        if (throwOn && throwOn.key === key && throwOn.id === p.id) throw new Error('boom');
        (seen[key] ??= []).push(p.id);
      },
    }));

  it('[VEX-003] every kind sees the same positions in the same order, `calls` times each; the warmup is untimed, on the first position of EACH scenario, before its timed calls', async () => {
    const seen: Record<string, string[]> = {};
    const { clock, reads } = triangularClock();
    const out = await sampleCosts(positions, fakeKinds(seen), 2, clock);
    const timed = (ids: string[], calls: number): string[] => ids.flatMap((id) => Array<string>(calls).fill(id));
    for (const key of COST_KEYS) {
      const calls = key === 'rollout' ? 1 : 3;
      expect(seen[key]).toEqual(['a0', 'a0', ...timed(['a0', 'a1', 'a2'], calls), 'b0', 'b0', ...timed(['b0', 'b1'], calls)]);
    }
    // the clock is read twice per timed call and never for a warmup call: 5 positions x (3 + 3 + 3 + 1) calls
    expect(reads()).toBe(2 * 5 * 10);
    expect(out['a']!.evaluate).toHaveLength(9);
    expect(out['b']!.learned).toHaveLength(6);
    expect(out['a']!.rollout).toHaveLength(3);
    expect(out['b']!.rollout).toHaveLength(2);
    expect(Object.keys(out['a']!)).toEqual([...COST_KEYS]);
  });

  it('[VEX-003] a kind that throws aborts the run with an error naming the kind, the scenario and the position', async () => {
    const seen: Record<string, string[]> = {};
    await expect(sampleCosts(positions, fakeKinds(seen, { key: 'learned', id: 'b0' }), 0, () => 0)).rejects.toThrow(
      /learned.*b.*position 0.*boom/s,
    );
  });

  it('[VEX-003] a throw during the warmup aborts too', async () => {
    const seen: Record<string, string[]> = {};
    await expect(sampleCosts(positions, fakeKinds(seen, { key: 'features', id: 'a0' }), 1, () => 0)).rejects.toThrow(/features.*boom/s);
  });
});

describe('[VEX-003] the output object', () => {
  it('[VEX-003] has the fixed shape and key order', () => {
    const samples = { x: { evaluate: [1], learned: [2], features: [3], rollout: [4] } };
    const out = buildCostOutput({
      enginePin: 'f'.repeat(40),
      modelHash: 'm'.repeat(64),
      loadavgBefore: [1, 2, 3],
      loadavgAfter: [4, 5, 6],
      config: { perScenario: 40, calls: 5, warmup: 5 },
      source: { dir: 'd', files: ['games-0001.jsonl.gz'], games: 3, seedPrefixes: ['r4trn'] },
      positions: { x: 1 },
      samples,
    });
    expect(Object.keys(out)).toEqual(['schema', 'enginePin', 'modelHash', 'loadavgBefore', 'loadavgAfter', 'config', 'source', 'positions', 'samples']);
    expect(out.source).toEqual({ dir: 'd', files: ['games-0001.jsonl.gz'], games: 3, seedPrefixes: ['r4trn'] });
    expect(Object.keys(out.source)).toEqual(['dir', 'files', 'games', 'seedPrefixes']);
    expect(out.schema).toBe(1);
    expect(Object.keys(out.config)).toEqual(['perScenario', 'calls', 'warmup']);
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });

  it('[VEX-003] the fixed scenarios are the five calibration scenarios of SEA-003, the kinds are four', () => {
    expect([...COST_SCENARIOS]).toEqual(['sk-s7', 'sk-s28', 'lma-6', 'lma-8', 'demo-crossroads']);
    expect([...COST_KEYS]).toEqual(['evaluate', 'learned', 'features', 'rollout']);
  });
});

/** Plays a game with a seeded random driver to its end (or `cap` decisions): the record as the arena writes it, the bots are labels. */
function recordOf(id: string, seed: string, over: Partial<GateRecord> = {}): GateRecord {
  const sc = scenarioById(id)!;
  const mirror = over.mirror ?? false;
  const { engine, state: s0 } = newGame(sc, mirror ? seed + MIRROR : seed, { los: 'grid' });
  const rand = rngFor(seed, 'driver', 'random');
  const actions: Action[] = [];
  let state: GameState = s0;
  for (let i = 0; i < 4000 && !state.result; i++) {
    const dec = (engine as Engine).currentDecision(state);
    if (!dec) break;
    const legal = engine.legalActions(state, dec.owner);
    const a = legal[Math.floor(rand() * legal.length)]!;
    state = engine.submit(state, a).state;
    actions.push(a);
  }
  const sides = sc.sides.map((s) => s.side);
  return {
    key: `key-${id}-${seed}${mirror ? '-m' : ''}`,
    scenarioId: id,
    seed,
    mirror,
    los: 'grid',
    bots: { [sides[0]!]: { id: 'heuristic' }, [sides[1]!]: { id: 'heuristic2' } },
    actions,
    checkpoints: [{ seq: state.seq, hash: hashValue(state) }],
    result: state.result,
    capped: !state.result,
    ...over,
  };
}

describe('[VEX-003] a real tiny replay', () => {
  const rec = recordOf('sk-s7', 'cost-e2e');
  const attacker = attackerOf(scenarioById('sk-s7')!);

  it('[VEX-003] the played game is decided', () => {
    expect(rec.result?.winner).toBeTruthy();
  });

  it('[VEX-003] positions are first states of the attacker\'s own Player Turns after the previous one ended, never finished, spread over the list', () => {
    const all = collectCostPositions(() => [rec], 1000);
    expect(all.found['sk-s7']).toBeGreaterThanOrEqual(2);
    expect(all.positions['sk-s7']).toHaveLength(all.found['sk-s7']!);
    for (const p of all.positions['sk-s7']!) {
      expect(p.view.attacker).toBe(attacker);
      expect(p.view.result).toBeFalsy();
      expect(p.scenario).toBe('sk-s7');
      expect(p.attacker).toBe(attacker);
    }
    const turns = all.positions['sk-s7']!.map((p) => p.turn);
    expect([...turns].sort((a, b) => a - b)).toEqual(turns);
    expect(new Set(turns).size).toBe(turns.length);
    const two = collectCostPositions(() => [rec], 2);
    expect(two.found['sk-s7']).toBe(all.found['sk-s7']); // the number found does not depend on the cap
    expect(two.positions['sk-s7']!.map((p) => p.turn)).toEqual(spreadIndices(turns.length, 2).map((i) => turns[i]!));
  });

  it('[VEX-003] the rollout match seed follows the arena convention: the record seed, with the mirror suffix for a mirrored record', () => {
    const plain = collectCostPositions(() => [rec], 1000).positions['sk-s7']!;
    expect(plain.every((p) => p.init.seed === 'cost-e2e')).toBe(true);
    const mirrored = recordOf('sk-s7', 'cost-mir', { mirror: true });
    expect(mirrored.result?.winner).toBeTruthy();
    const ps = collectCostPositions(() => [mirrored], 1000).positions['sk-s7']!;
    expect(ps.length).toBeGreaterThan(0);
    expect(ps.every((p) => p.init.seed === 'cost-mir' + MIRROR)).toBe(true);
  });

  it('[VEX-003] the source: verified games that contributed a position, and the sorted distinct seed prefixes (mirror suffix ignored)', () => {
    const a = recordOf('sk-s7', 'r4trn-1');
    const b = recordOf('sk-s7', 'r4trn-2', { mirror: true });
    const c = recordOf('sk-s7', 'gate-3');
    const bad: GateRecord = { ...recordOf('sk-s7', 'zzz-9'), checkpoints: [{ seq: 1, hash: 'deadbeef' }] };
    const out = collectCostPositions(() => [a, b, c, bad], 1000);
    expect(out.source.games).toBe(3);
    expect(out.source.seedPrefixes).toEqual(['gate', 'r4trn']);
    // a game that gives no chosen position is not counted: one position wanted, the first game holds it
    const one = collectCostPositions(() => [a, b, c], 1);
    expect(one.source.games).toBe(1);
    expect(one.source.seedPrefixes).toEqual(['r4trn']);
    expect(collectCostPositions(() => [], 5).source).toEqual({ games: 0, seedPrefixes: [] });
  });

  it('[VEX-003] the other scenarios and unusable records give no positions; all five scenarios are keyed', () => {
    const bad: GateRecord = { ...rec, key: 'bad', checkpoints: [{ seq: rec.checkpoints[0]!.seq, hash: 'deadbeef' }] };
    const other = recordOf('lma-10', 's15');
    const out = collectCostPositions(() => [bad, other], 5);
    expect(Object.keys(out.positions)).toEqual([...COST_SCENARIOS]);
    expect(Object.keys(out.found)).toEqual([...COST_SCENARIOS]);
    for (const id of COST_SCENARIOS) {
      expect(out.found[id]).toBe(0);
      expect(out.positions[id]).toEqual([]);
    }
  });

  it('[VEX-003] two positions, one call each: the four sample arrays have the right lengths and finite non-negative values', async () => {
    const model = loadValueModel(modelJson());
    const { positions, found } = collectCostPositions(() => [rec], 2);
    const chosen = { 'sk-s7': positions['sk-s7']! };
    expect(chosen['sk-s7']).toHaveLength(2);
    expect(found['sk-s7']).toBeGreaterThanOrEqual(2);
    const samples = await sampleCosts(chosen, costKinds(model, 1), 0, () => performance.now());
    const s = samples['sk-s7']!;
    expect(s.evaluate).toHaveLength(2);
    expect(s.learned).toHaveLength(2);
    expect(s.features).toHaveLength(2);
    expect(s.rollout).toHaveLength(2);
    for (const key of COST_KEYS) for (const x of s[key]) expect(Number.isFinite(x) && x >= 0).toBe(true);
    expect(s.rollout.every((x) => x > 0)).toBe(true);
  });
});

describe('[VEX-003] env counts', () => {
  it('[VEX-003] a missing or empty value is the default; a whole number is itself', () => {
    expect(parseCount('PER_SCENARIO', undefined, 40, 1)).toBe(40);
    expect(parseCount('PER_SCENARIO', '', 40, 1)).toBe(40);
    expect(parseCount('CALLS', '7', 5, 1)).toBe(7);
    expect(parseCount('WARMUP', '0', 5, 0)).toBe(0);
  });

  it('[VEX-003] anything else, or a value below the minimum, is refused naming the variable', () => {
    for (const bad of ['abc', '-1', '1.5', '10x']) expect(() => parseCount('CALLS', bad, 5, 1)).toThrow(/CALLS.*whole number/);
    expect(() => parseCount('CALLS', '0', 5, 1)).toThrow(/CALLS.*>= 1/);
  });
});
