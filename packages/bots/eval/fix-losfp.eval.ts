/**
 * [FIX-002] Integration check of `fixLosFp` (opt-in, a few games): Heuristic 2 as the Italian attacker of sk-s31 (the 12 FP the
 * railroad must see, or the building) against `pass` and against the default Heuristic 2, 4 seeds, flag 0 and 1. Per configuration
 * (summed over the seeds) it reports
 *  - the firepower the Italians bring to bear on the railroad (the rules' `losFirepower` count) in the last position seen of
 *    Turn 2 and of Turn 4, and the number of units that count (firepower > 0) then;
 *  - the Italian stacks (distinct Locations with personnel) on the map at the end of Turn 2 and Turn 4 (those that have been moved
 *    towards the goal hexes; the Italians enter on Turn 1, so all of them are off the map before);
 *  - the games won by the Italians, the mean final Turn.
 * 4 seeds only show a direction, not an effect size. Run from `packages/bots`, in the background:
 *   nice -n 10 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/fix-losfp.eval.ts --silent=false --disableConsoleIntercept
 */
import { it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import type { GameState, SideId } from '@asl/engine';
import { losFirepower, statics } from '@asl/rules';
import type { LosFirepowerVc } from '@asl/rules';
import { makeHeuristic2Bot, passBot } from '../src';
import type { BotRuntime } from '../src';
import { attackerOf, playMatch } from '../test/harness';

const SEEDS = ['d0', 'd1', 'd2', 'd3'];
const FLAGS = [0, 1] as const;
const MARKS = [2, 4] as const;
type Opponent = 'pass' | 'heuristic2';

interface Mark {
  fp: number;
  counting: number;
  stacks: number;
}
interface Game {
  wins: number;
  turns: number;
  capped: number;
  at: Record<number, Mark>;
}

async function play(seed: string, opp: Opponent, flag: 0 | 1): Promise<Game> {
  const sc = scenarioById('sk-s31')!;
  const att = attackerOf(sc);
  const { engine } = newGame(sc, seed, { los: 'grid' });
  const vc = sc.victory.find((v) => v.kind === 'losFirepower') as LosFirepowerVc;
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === att ? makeHeuristic2Bot({ fixLosFp: flag }) : opp === 'pass' ? passBot : makeHeuristic2Bot();
  const last: Record<number, GameState> = {};
  const m = await playMatch({
    scenario: sc,
    seed,
    bots,
    onDecision: (ev) => {
      last[ev.real.turn] = ev.real;
    },
  });
  const at: Record<number, Mark> = {};
  for (const t of MARKS) {
    const st = last[t];
    if (!st) {
      at[t] = { fp: 0, counting: 0, stacks: 0 };
      continue;
    }
    const env = engine.env(st);
    const lf = losFirepower(env, vc);
    const counters = statics(env).counters;
    const hexes = new Set<string>();
    for (const p of Object.values(st.pieces)) {
      if (p.side === att && p.loc.kind === 'hex' && ['squad', 'hs', 'crew', 'leader'].includes(counters[p.defId]?.kind ?? '')) hexes.add(p.loc.hex);
    }
    at[t] = { fp: lf.total, counting: lf.units.filter((u) => u.fp > 0).length, stacks: hexes.size };
  }
  return { wins: m.winner === att ? 1 : 0, turns: m.finalTurn, capped: m.capped ? 1 : 0, at };
}

it.each(['pass', 'heuristic2'] as Opponent[])('sk-s31: Heuristic 2 Italian attacker against %s, fixLosFp 0 / 1', async (opp) => {
  for (const flag of FLAGS) {
    let wins = 0;
    let turns = 0;
    let capped = 0;
    const sum: Record<number, Mark> = { 2: { fp: 0, counting: 0, stacks: 0 }, 4: { fp: 0, counting: 0, stacks: 0 } };
    const perSeed: string[] = [];
    for (const seed of SEEDS) {
      const g = await play(seed, opp, flag);
      wins += g.wins;
      turns += g.turns;
      capped += g.capped;
      for (const t of MARKS) {
        sum[t]!.fp += g.at[t]!.fp;
        sum[t]!.counting += g.at[t]!.counting;
        sum[t]!.stacks += g.at[t]!.stacks;
      }
      perSeed.push(`${seed}:${g.wins ? 'W' : 'L'}/T${g.turns}/fp2=${g.at[2]!.fp}/fp4=${g.at[4]!.fp}`);
    }
    const n = SEEDS.length;
    const f = (x: number): string => (x / n).toFixed(2);
    console.log(
      `sk-s31 it vs ${opp} [fixLosFp ${flag}] games=${n} wins=${wins} capped=${capped} meanTurn=${f(turns)} | meanFP@T2=${f(sum[2]!.fp)} meanFP@T4=${f(sum[4]!.fp)} | countingUnits@T2=${f(sum[2]!.counting)} @T4=${f(sum[4]!.counting)} | stacksOnMap@T2=${f(sum[2]!.stacks)} @T4=${f(sum[4]!.stacks)} | ${perSeed.join(' ')}`,
    );
  }
});
