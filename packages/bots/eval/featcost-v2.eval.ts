/**
 * Informal featurisation cost of schema 2 against schema 1 (R5b task 2.5; NOT the IMF-004 measurement, which `arena imitation-featcost` makes on
 * 2000 recorded decisions). It plays one short seeded Heuristic 2 game in each of the five calibration scenarios, takes `PER_SCENARIO` decisions with
 * more than one legal action spread evenly over it, and times per decision the context plus one candidate vector per legal action, with schema 1 and
 * with schema 2, COLD: each timed call gets a fresh shallow copy of the view (the memos are keyed by the view object, so nothing is reused; the bot
 * also sees a new view per decision). One process, one thread: run it ALONE, in the background, from `packages/bots`:
 *   nice -n 10 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/featcost-v2.eval.ts
 *
 * Env (defaults in brackets): PER_SCENARIO decisions per scenario [60]; CALLS timed calls per decision and schema, the median is the decision's time
 * [3]; WARMUP untimed decisions first [10]; STEP_CAP decisions played per game [1200]; SEED [featcost].
 */
import { loadavg } from 'node:os';
import { it } from 'vitest';
import { candidateFeatures, candidateFeaturesV2, contextFeatures, contextFeaturesV2 } from '../src/imitation';
import { allPositions, pickEvenly } from '../test/imitationPositions';
import type { Position } from '../test/imitationPositions';
import { COST_SCENARIOS, parseCount } from './value-cost';

const PER_SCENARIO = parseCount('PER_SCENARIO', process.env.PER_SCENARIO, 60, 1);
const CALLS = parseCount('CALLS', process.env.CALLS, 3, 1);
const WARMUP = parseCount('WARMUP', process.env.WARMUP, 10, 0);
const STEP_CAP = parseCount('STEP_CAP', process.env.STEP_CAP, 1200, 1);
const SEED = process.env.SEED ?? 'featcost';

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? NaN : s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const quantile = (xs: number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? NaN : s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]!;
};

/** One cold featurisation of a decision (a new view object each call) with schema `v`; returns the milliseconds. */
function timeOnce(p: Position, v: 1 | 2): number {
  const view = { ...p.view };
  const t0 = performance.now();
  if (v === 1) {
    contextFeatures(view, p.side, p.engine);
    for (const a of p.legal) candidateFeatures(view, a, p.side, p.engine);
  } else {
    contextFeaturesV2(view, p.side, p.engine);
    for (const a of p.legal) candidateFeaturesV2(view, a, p.side, p.engine);
  }
  return performance.now() - t0;
}

const fmt = (x: number): string => x.toFixed(2);

it('times the featurisation of one decision with schema 1 and schema 2 on decisions of one short game per scenario', async () => {
  const per: Record<string, { n: number; cands: number; t1: number[]; t2: number[] }> = {};
  const all1: number[] = [];
  const all2: number[] = [];
  const loadBefore = loadavg();
  for (const id of COST_SCENARIOS) {
    const ps = await allPositions(id, { seed: SEED, stepCap: STEP_CAP });
    const chosen = pickEvenly(ps, PER_SCENARIO);
    // warm up the JIT and the lazy caches of the rules on the first decisions (untimed)
    for (const p of chosen.slice(0, WARMUP)) {
      timeOnce(p, 1);
      timeOnce(p, 2);
    }
    const t1: number[] = [];
    const t2: number[] = [];
    let cands = 0;
    for (const p of chosen) {
      const a = Array.from({ length: CALLS }, () => timeOnce(p, 1));
      const b = Array.from({ length: CALLS }, () => timeOnce(p, 2));
      t1.push(median(a));
      t2.push(median(b));
      cands += p.legal.length;
    }
    per[id] = { n: chosen.length, cands, t1, t2 };
    all1.push(...t1);
    all2.push(...t2);
    console.log(
      `${id}: ${chosen.length} of ${ps.length} decisions, ${(cands / Math.max(1, chosen.length)).toFixed(1)} candidates each; ` +
        `schema 1 median ${fmt(median(t1))} p90 ${fmt(quantile(t1, 0.9))} ms; schema 2 median ${fmt(median(t2))} p90 ${fmt(quantile(t2, 0.9))} ms`,
    );
  }
  const loadAfter = loadavg();
  console.log(
    `ALL ${all2.length} decisions: schema 1 median ${fmt(median(all1))} p90 ${fmt(quantile(all1, 0.9))} max ${fmt(Math.max(...all1))} ms; ` +
      `schema 2 median ${fmt(median(all2))} p90 ${fmt(quantile(all2, 0.9))} max ${fmt(Math.max(...all2))} ms; ` +
      `load ${loadBefore.map((x) => x.toFixed(2)).join('/')} -> ${loadAfter.map((x) => x.toFixed(2)).join('/')}`,
  );
});
