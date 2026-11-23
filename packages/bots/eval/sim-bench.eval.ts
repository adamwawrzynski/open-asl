/**
 * Microbenchmark of the rollout simulator (tasks 4.2): the cost per decision of `redactState` and of Heuristic 2 (its
 * plan is rebuilt once per Player Turn, so the decisions that build one are timed apart), the cost per engine action, and
 * the milliseconds per rollout (rest of the own Player Turn + `OPP` opponent Player Turns) in each scenario. Not part of
 * the normal suite. Run from `packages/bots`, preferably on a quiet machine (the numbers are wall time of one process):
 *   nice -n 10 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/sim-bench.eval.ts
 *
 * Env (defaults in brackets):
 *   SCEN        comma list of scenario ids                                       [sk-s7,sk-s35]
 *   DECISIONS   decisions of the H2-vs-H2 game that are timed (a prefix)         [600]
 *   POSITIONS   own Player Turn starts (the first ones of the game) to roll out from   [3]
 *   ROLLOUTS    rollouts per position (different rollout indices)                [4]
 *   OPP         opponent Player Turns per rollout                                [1]
 */
import { it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { redactState } from '@asl/rules';
import type { Action, GameState, SideId } from '@asl/engine';
import { rngFor } from '../src';
import { mergeParams2 } from '../src/heuristic2/params';
import { createHeuristic2Policy } from '../src/heuristic2/policy';
import { rollout } from '../src/search/sim';
import type { RolloutSpec, SimStats } from '../src/search/sim';

const env = (name: string, def: string): string => process.env[name] || def;
const SCEN = env('SCEN', 'sk-s7,sk-s35').split(',');
const DECISIONS = Number(env('DECISIONS', '600'));
const POSITIONS = Number(env('POSITIONS', '3'));
const ROLLOUTS = Number(env('ROLLOUTS', '4'));
const OPP = Number(env('OPP', '1'));

const mean = (xs: number[]): number => (xs.length === 0 ? NaN : xs.reduce((a, b) => a + b, 0) / xs.length);
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? NaN : s[Math.floor(s.length / 2)]!;
};
const fmt = (x: number): string => (Number.isNaN(x) ? 'n/a' : x.toFixed(3));

for (const id of SCEN) {
  it(`times the rollout simulator in ${id}`, async () => {
    const sc = scenarioById(id)!;
    const seed = 'sim-bench';
    const { engine, state: s0 } = newGame(sc, seed, { los: 'grid' });
    const sides = sc.sides.map((s) => s.side);
    const plansBuilt = { n: 0 };
    const policies = new Map<SideId, (req: Parameters<ReturnType<typeof createHeuristic2Policy>>[0]) => Action>();
    const rands = new Map<SideId, () => number>();
    for (const side of sides) {
      policies.set(side, createHeuristic2Policy({ scenario: sc, side, engine, seed }, mergeParams2(), { onPlan: () => plansBuilt.n++ }));
      rands.set(side, rngFor(seed, side, 'sim-bench'));
    }
    const tRedact: number[] = [];
    const tPlan: number[] = [];
    const tNoPlan: number[] = [];
    const tEngine: number[] = [];
    const starts: Array<{ view: GameState; seat: SideId }> = [];
    let state = s0;
    let key = '';
    for (let i = 0; i < DECISIONS && !state.result; i++) {
      const owner = engine.currentDecision(state)!.owner;
      if (state.phase !== 'setup' && `${state.turn}|${state.attacker}` !== key) {
        key = `${state.turn}|${state.attacker}`;
        if (state.attacker === sc.firstSide && starts.length < POSITIONS) starts.push({ view: redactState(engine, state, state.attacker), seat: state.attacker });
      }
      let t = performance.now();
      const view = redactState(engine, state, owner);
      tRedact.push(performance.now() - t);
      t = performance.now();
      const legal = engine.legalActions(state, owner);
      const tLegal = performance.now() - t;
      const before = plansBuilt.n;
      t = performance.now();
      const a = policies.get(owner)!({ view, legal, rand: rands.get(owner)!, signal: new AbortController().signal });
      (plansBuilt.n > before ? tPlan : tNoPlan).push(performance.now() - t);
      t = performance.now();
      state = engine.submit(state, a).state;
      tEngine.push(tLegal + performance.now() - t);
    }

    const perRollout: number[] = [];
    const actions: number[] = [];
    for (const [p, s] of starts.entries()) {
      for (let r = 0; r < ROLLOUTS; r++) {
        const stats: SimStats = { rollouts: 0, actions: 0, wallMs: 0, truncated: 0 };
        const spec: RolloutSpec = { init: { scenario: sc, side: s.seat, engine, seed }, view: s.view, base: {}, preset: {}, opponentTurns: OPP, searchIndex: p, rolloutIndex: r };
        const t = performance.now();
        await rollout(spec, { sliceMs: 0, stats });
        perRollout.push(performance.now() - t);
        actions.push(stats.actions);
      }
    }
    const row = [
      `| ${id}`,
      tRedact.length,
      fmt(mean(tRedact)),
      fmt(mean(tNoPlan)),
      `${fmt(mean(tPlan))} (n=${tPlan.length})`,
      fmt(mean(tEngine)),
      fmt(mean(perRollout)),
      fmt(median(perRollout)),
      fmt(mean(actions)),
      fmt(mean(perRollout) / mean(actions)),
      '|',
    ].join(' | ');
    console.log(
      [
        `sim-bench ${id}: load average ${(await import('node:os')).loadavg().map((x) => x.toFixed(1)).join(' ')}, OPP=${OPP}`,
        '| scenario | decisions | redactState ms | H2 decision ms (no plan) | H2 decision ms (plan built) | legalActions+submit ms | rollout ms (mean) | rollout ms (median) | actions per rollout | ms per rollout action |',
        row,
      ].join('\n'),
    );
  });
}
