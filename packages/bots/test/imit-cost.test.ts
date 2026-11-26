import { describe, expect, it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { MIRROR, hashValue } from '@asl/engine';
import type { Action, Engine, GameState } from '@asl/engine';
import { rngFor } from '../src';
import { candidateFeatures, contextFeatures, loadImitationModel, scoreCandidates } from '../src/imitation';
import type { GateRecord } from '../eval/gate-extract';
import { COST_SCENARIOS, spreadIndices } from '../eval/value-cost';
import {
  DECISION_KEYS,
  buildDecisionCostOutput,
  collectDecisionPositions,
  decisionKinds,
  sampleDecisionCosts,
  timeDecision,
} from '../eval/imit-cost';
import type { DecisionKinds } from '../eval/imit-cost';
import { imitationModelJson } from './imitationModelFixture';

/** Plays a game with a seeded random driver to its end (or 4000 decisions): the record as the arena writes it, the bots are labels. */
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
    bots: { [sides[0]!]: { id: 'imit' }, [sides[1]!]: { id: 'heuristic2' } },
    actions,
    checkpoints: [{ seq: state.seq, hash: hashValue(state) }],
    result: state.result,
    capped: !state.result,
    ...over,
  };
}

describe('[IMP-005] the decision timer: featurisation and scoring are timed apart', () => {
  /** A fake position and kinds that advance a manual clock: featurising costs 5 ms, scoring 7 ms. */
  const fake = (calls: string[]): { clock: () => number; kinds: DecisionKinds<{ id: string }> } => {
    let t = 0;
    return {
      clock: () => t,
      kinds: {
        featurise: (p) => {
          calls.push(`featurise ${p.id}`);
          t += 5;
          return { context: [1], candidates: [{ typeIndex: 0, numeric: [2] }] };
        },
        score: (p, f) => {
          calls.push(`score ${p.id} on ${JSON.stringify(f)}`);
          t += 7;
          return [0];
        },
      },
    };
  };

  it('times the featurisation (context and every candidate) and the scoring of ONE call apart, scoring on the features of the same call', () => {
    const calls: string[] = [];
    const { clock, kinds } = fake(calls);
    expect(timeDecision({ id: 'p' }, kinds, clock)).toEqual({ featuriseMs: 5, scoreMs: 7 });
    expect(calls).toEqual(['featurise p', 'score p on {"context":[1],"candidates":[{"typeIndex":0,"numeric":[2]}]}']);
  });

  it('a kind that throws is an error naming the kind', () => {
    const calls: string[] = [];
    const { clock, kinds } = fake(calls);
    expect(() => timeDecision({ id: 'p' }, { ...kinds, score: () => { throw new Error('boom'); } }, clock)).toThrow(/score.*boom/s);
    expect(() => timeDecision({ id: 'p' }, { ...kinds, featurise: () => { throw new Error('bang'); } }, clock)).toThrow(/featurise.*bang/s);
  });

  it('the sampler gives, per scenario, `calls` timed calls per position for each part, on the same positions in the same order; the warmup is untimed and on the first position of each scenario', () => {
    const calls: string[] = [];
    const { clock, kinds } = fake(calls);
    const out = sampleDecisionCosts({ a: [{ id: 'a0' }, { id: 'a1' }], b: [{ id: 'b0' }] }, kinds, { calls: 3, warmup: 2 }, clock);
    expect(Object.keys(out)).toEqual(['a', 'b']);
    expect(Object.keys(out['a']!)).toEqual([...DECISION_KEYS]);
    expect(out['a']).toEqual({ featurise: Array(6).fill(5), score: Array(6).fill(7) });
    expect(out['b']).toEqual({ featurise: Array(3).fill(5), score: Array(3).fill(7) });
    const featurised = calls.filter((c) => c.startsWith('featurise')).map((c) => c.slice(10));
    // warmup (2 untimed calls) on a0, then 3 timed calls on a0 and on a1; the same for b
    expect(featurised).toEqual(['a0', 'a0', 'a0', 'a0', 'a0', 'a1', 'a1', 'a1', 'b0', 'b0', 'b0', 'b0', 'b0']);
  });

  it('a scenario without positions has no samples (the runner refuses it)', () => {
    const { clock, kinds } = fake([]);
    expect(sampleDecisionCosts({ a: [] }, kinds, { calls: 2, warmup: 1 }, clock)).toEqual({ a: { featurise: [], score: [] } });
  });

  it('the real kinds featurise with the engine and the view of the position and score with the model: one finite logit per legal action', () => {
    const rec = recordOf('sk-s7', 'imit-cost-real');
    const pos = collectDecisionPositions(() => [rec], 3).positions['sk-s7']!;
    expect(pos.length).toBe(3);
    const model = loadImitationModel(imitationModelJson({ seed: 7 }));
    const kinds = decisionKinds(model);
    for (const p of pos) {
      const f = kinds.featurise(p);
      expect(f.candidates).toHaveLength(p.legal.length);
      expect(f.context).toEqual(contextFeatures(p.view, p.side, p.engine));
      const logits = kinds.score(p, f);
      expect(logits).toHaveLength(p.legal.length);
      expect(logits.every(Number.isFinite)).toBe(true);
      // exactly what the bot computes for this decision (IMP-004): the features of the view, scored by the model
      expect(logits).toEqual(scoreCandidates(contextFeatures(p.view, p.side, p.engine), p.legal.map((a) => candidateFeatures(p.view, a, p.side, p.engine)), model));
    }
    const out = sampleDecisionCosts({ 'sk-s7': pos }, kinds, { calls: 2, warmup: 1 }, () => performance.now());
    expect(out['sk-s7']!.featurise).toHaveLength(6);
    expect(out['sk-s7']!.score).toHaveLength(6);
    expect([...out['sk-s7']!.featurise, ...out['sk-s7']!.score].every((x) => Number.isFinite(x) && x >= 0)).toBe(true);
  });
});

describe('[IMP-005] positions from recorded games', () => {
  const rec = recordOf('sk-s7', 'imit-cost-a');

  it('the recorded game is decided', () => {
    expect(rec.result?.winner).toBeTruthy();
  });

  it('every position is a decision of the record with more than one legal action, asked in the replayed state, with the redacted view of the side that decides', () => {
    const all = collectDecisionPositions(() => [rec], 100000);
    const pos = all.positions['sk-s7']!;
    expect(all.found['sk-s7']).toBe(pos.length);
    expect(pos.length).toBeGreaterThan(5);
    // replay by hand: the decisions with at least two legal actions, in record order
    const { engine, state: s0 } = newGame(scenarioById('sk-s7')!, 'imit-cost-a', { los: 'grid' });
    let state = s0;
    const want: { side: string; n: number }[] = [];
    for (const a of rec.actions) {
      const legal = engine.legalActions(state, a.side);
      if (legal.length > 1) want.push({ side: a.side, n: legal.length });
      state = engine.submit(state, a).state;
    }
    expect(pos.map((p) => ({ side: p.side, n: p.legal.length }))).toEqual(want);
    for (const p of pos) {
      expect(p.scenario).toBe('sk-s7');
      expect(p.view).toBeDefined();
      expect(p.game).toBe(rec.key);
    }
  });

  it('spreads the wanted number evenly over the whole list; the number found does not depend on the cap', () => {
    const all = collectDecisionPositions(() => [rec], 100000);
    const four = collectDecisionPositions(() => [rec], 4);
    expect(four.found).toEqual(all.found);
    const keep = spreadIndices(all.positions['sk-s7']!.length, 4);
    expect(four.positions['sk-s7']!.map((p) => `${p.side}/${p.legal.length}`)).toEqual(keep.map((i) => `${all.positions['sk-s7']![i]!.side}/${all.positions['sk-s7']![i]!.legal.length}`));
  });

  it('has an entry for each of the five calibration scenarios, empty when none is found, and ignores other scenarios', () => {
    const out = collectDecisionPositions(() => [rec, recordOf('lma-4', 'imit-cost-x')], 5);
    expect(Object.keys(out.positions)).toEqual([...COST_SCENARIOS]);
    expect(out.positions['lma-6']).toEqual([]);
    expect(out.found['lma-6']).toBe(0);
  });

  it('refuses nothing silently: a record whose replay does not verify gives no positions and is not a source game', () => {
    const bad: GateRecord = { ...recordOf('sk-s7', 'imit-cost-bad'), checkpoints: [{ seq: 1, hash: 'deadbeef' }] };
    const out = collectDecisionPositions(() => [bad, rec], 100000);
    expect(out.positions['sk-s7']!.every((p) => p.game === rec.key)).toBe(true);
    expect(out.source.games).toBe(1);
  });

  it('the source: the games that gave a position and the sorted distinct seed prefixes (a mirror suffix ignored)', () => {
    const a = recordOf('sk-s7', 'r5trn-1');
    const b = recordOf('sk-s7', 'r5trn-2', { mirror: true });
    const c = recordOf('sk-s7', 'r5cost-3');
    const out = collectDecisionPositions(() => [a, b, c], 100000);
    expect(out.source.games).toBe(3);
    expect(out.source.seedPrefixes).toEqual(['r5cost', 'r5trn']);
    expect(collectDecisionPositions(() => [a, b, c], 1).source.games).toBe(1);
  });
});

describe('[IMP-005] the samples file', () => {
  it('has the fixed shape and key order, the two parts per scenario, and is JSON', () => {
    const out = buildDecisionCostOutput({
      enginePin: 'f'.repeat(40),
      modelHash: 'm'.repeat(64),
      loadavgBefore: [1, 2, 3],
      loadavgAfter: [4, 5, 6],
      config: { perScenario: 40, calls: 5, warmup: 5 },
      source: { dir: 'd', files: ['games-0001.jsonl.gz'], games: 3, seedPrefixes: ['r5trn'] },
      positions: { x: 1 },
      samples: { x: { featurise: [1], score: [2] } },
    });
    expect(Object.keys(out)).toEqual(['schema', 'kind', 'enginePin', 'modelHash', 'loadavgBefore', 'loadavgAfter', 'config', 'source', 'positions', 'samples']);
    expect(out.schema).toBe(1);
    expect(out.kind).toBe('imit-decision-cost');
    expect(Object.keys(out.config)).toEqual(['perScenario', 'calls', 'warmup']);
    expect(Object.keys(out.source)).toEqual(['dir', 'files', 'games', 'seedPrefixes']);
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });

  it('the parts are two and the scenarios are the five calibration scenarios of SEA-003', () => {
    expect([...DECISION_KEYS]).toEqual(['featurise', 'score']);
    expect([...COST_SCENARIOS]).toEqual(['sk-s7', 'sk-s28', 'lma-6', 'lma-8', 'demo-crossroads']);
  });
});
