/**
 * [FIX-006] Integration check of `fixClearPosture` (opt-in, a few games): the Heuristic 2 DEFENDER of lma-6 (`noGoodOrderEnemyIn`) and lma-7
 * (`clearAreas`) against the default Heuristic 2 and against R1 (`heuristic`) as the attacker, 4 seeds, flag 0 and 1. Per configuration
 * (summed over the seeds) it reports, for the defender,
 *  - the on-map steps it made after its entry steps (a `move.step` of a stack that stands on the map; the entry step of a reinforcement is
 *    the step of a stack still off board, which both flag values make);
 *  - the Good Order MMC it has inside the condition's area and outside it in the last position seen (before the final action);
 *  - the games: wins of the defender, mean final Turn.
 * 4 seeds only show a direction, not an effect size. Run from `packages/bots`, in the background:
 *   nice -n 10 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/fix-clear.eval.ts --silent=false --disableConsoleIntercept
 * (the report lines are console output, which the flags keep).
 */
import { it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import type { GameState, HexId, SideId } from '@asl/engine';
import type { MoveState } from '@asl/rules';
import { isGoodOrder, mmc, statics } from '@asl/rules';
import { findBot, makeHeuristic2Bot } from '../src';
import type { BotRuntime } from '../src';
import { attackerOf, playMatch } from '../test/harness';

const SEEDS = ['d0', 'd1', 'd2', 'd3'];
const FLAGS = [0, 1] as const;
type Attacker = 'heuristic2' | 'heuristic';

interface Tally {
  games: number;
  wins: number;
  turns: number;
  capped: number;
  steps: number;
  inArea: number;
  outside: number;
}
const zero = (): Tally => ({ games: 0, wins: 0, turns: 0, capped: 0, steps: 0, inArea: 0, outside: 0 });

/** The map hexes of every area of the attacker's conditions (`noGoodOrderEnemyIn` hexes, `clearAreas` areas, also under `all` / `any`). */
function areaHexes(id: string, seed: string): Set<HexId> {
  const sc = scenarioById(id)!;
  const att = attackerOf(sc);
  const g = newGame(sc, seed, { los: 'grid' });
  const map = statics(g.engine.env(g.state)).map;
  type Vc = (typeof sc.victory)[number];
  const flat = (v: Vc): Vc[] => (v.kind === 'all' || v.kind === 'any' ? v.of.flatMap(flat) : [v]);
  const hs = sc.victory.filter((v) => v.side === att).flatMap(flat).flatMap((v) => (v.kind === 'noGoodOrderEnemyIn' ? v.hexes : v.kind === 'clearAreas' ? v.areas.flatMap((a) => a.hexes) : []));
  return new Set(hs.filter((h) => !!map.hex(h)));
}

async function play(id: string, seed: string, attacker: Attacker, flag: 0 | 1): Promise<Tally> {
  const sc = scenarioById(id)!;
  const att = attackerOf(sc);
  const def = sc.sides.map((s) => s.side).find((s) => s !== att)!;
  const attBot = attacker === 'heuristic' ? findBot('heuristic')! : makeHeuristic2Bot();
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === def ? makeHeuristic2Bot({ fixClearPosture: flag }) : attBot;
  const t = zero();
  let last: GameState | null = null;
  const m = await playMatch({
    scenario: sc,
    seed,
    bots,
    onDecision: (ev) => {
      last = ev.real;
      if (ev.side !== def || ev.action.type !== 'move.step') return;
      const ms = ev.real.ext['sk1.move'] as MoveState | undefined;
      const first = ms?.units[0];
      if (first !== undefined && ev.real.pieces[first]?.loc.kind === 'hex') t.steps++;
    },
  });
  t.games = 1;
  t.wins = m.winner === def ? 1 : 0;
  t.turns = m.finalTurn;
  t.capped = m.capped ? 1 : 0;
  if (last) {
    const state: GameState = last;
    const env = newGame(sc, seed, { los: 'grid' }).engine.env(state);
    const area = areaHexes(id, seed);
    for (const p of Object.values(state.pieces)) {
      if (p.side !== def || p.loc.kind !== 'hex' || !mmc(env, p) || !isGoodOrder(env, p)) continue;
      if (area.has(p.loc.hex)) t.inArea++;
      else t.outside++;
    }
  }
  return t;
}

it.each(['lma-6', 'lma-7'])('%s: Heuristic 2 defender against H2 and R1, fixClearPosture 0 / 1', async (id) => {
  for (const attacker of ['heuristic2', 'heuristic'] as Attacker[]) {
    for (const flag of FLAGS) {
      const x = zero();
      const perSeed: string[] = [];
      for (const seed of SEEDS) {
        const g = await play(id, seed, attacker, flag);
        for (const k of Object.keys(g) as (keyof Tally)[]) x[k] += g[k];
        perSeed.push(`${seed}:${g.wins ? 'W' : 'L'}/steps=${g.steps}/in=${g.inArea}/out=${g.outside}`);
      }
      console.log(
        `${id} defender vs ${attacker} [fixClearPosture ${flag}] games=${x.games} defenderWins=${x.wins} capped=${x.capped} meanTurn=${(x.turns / x.games).toFixed(2)} | onMapStepsAfterEntry=${x.steps} | GOmmcInArea(end)=${x.inArea} GOmmcOutside(end)=${x.outside} | ${perSeed.join(' ')}`,
      );
    }
  }
});
