/**
 * [FIX-005] Integration check of `fixCcAttack` (opt-in, a few games): Heuristic 2 on lma-6 and lma-10, 4 seeds, with the flag 0
 * and 1, in two seats:
 *  - attacker: H2(flag) against `pass`;
 *  - defender: H2(flag) against the default H2 attacker.
 * Per configuration (summed over the seeds) it reports, for the seat under test,
 *  - the Close Combat declarations it was asked for (`cc.declare` decisions), those that declared attacks, those declined although
 *    the rules listed an attacking option, and the attackers declared;
 *  - the personnel units in Melee in the last position seen (before the final action), of both sides;
 *  - the games: wins of the seat, mean final Turn.
 * 4 seeds only show a direction, not an effect size. Run from `packages/bots`, in the background:
 *   nice -n 10 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/fix-cc.eval.ts --silent=false --disableConsoleIntercept
 * (the report lines are console output, which the flags keep).
 */
import { it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import type { Action, GameState, SideId } from '@asl/engine';
import { inMelee, statics } from '@asl/rules';
import { makeHeuristic2Bot, passBot } from '../src';
import type { BotRuntime } from '../src';
import { attackerOf, playMatch } from '../test/harness';

const SEEDS = ['d0', 'd1', 'd2', 'd3'];
const FLAGS = [0, 1] as const;
type Seat = 'attacker' | 'defender';

interface Tally {
  games: number;
  wins: number;
  turns: number;
  decisions: number;
  withAttacks: number;
  declined: number;
  attackers: number;
  meleeUnitsAtEnd: number;
  capped: number;
}
const zero = (): Tally => ({ games: 0, wins: 0, turns: 0, decisions: 0, withAttacks: 0, declined: 0, attackers: 0, meleeUnitsAtEnd: 0, capped: 0 });

interface CcAttack {
  attackers: string[];
}
const attacksOf = (a: Action): CcAttack[] => (a.attacks as CcAttack[] | undefined) ?? [];

async function play(id: string, seed: string, seat: Seat, flag: 0 | 1): Promise<Tally> {
  const sc = scenarioById(id)!;
  const att = attackerOf(sc);
  const tested = sc.sides.map((s) => s.side).find((s) => (s === att) === (seat === 'attacker'))!;
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === tested ? makeHeuristic2Bot({ fixCcAttack: flag }) : seat === 'attacker' ? passBot : makeHeuristic2Bot();
  const t = zero();
  let last: GameState | null = null;
  const m = await playMatch({
    scenario: sc,
    seed,
    bots,
    onDecision: (ev) => {
      last = ev.real;
      if (ev.side !== tested || ev.action.type !== 'cc.declare') return;
      t.decisions++;
      const attacks = attacksOf(ev.action);
      if (attacks.length > 0) {
        t.withAttacks++;
        t.attackers += attacks.reduce((n, x) => n + x.attackers.length, 0);
      } else if (ev.legal.some((a) => attacksOf(a).length > 0)) t.declined++;
    },
  });
  t.games = 1;
  t.wins = m.winner === tested ? 1 : 0;
  t.turns = m.finalTurn;
  t.capped = m.capped ? 1 : 0;
  if (last) t.meleeUnitsAtEnd = meleeUnits(id, seed, last);
  return t;
}

/** Personnel units (both sides) standing in a Melee Location of `state`. */
function meleeUnits(id: string, seed: string, state: GameState): number {
  const env = newGame(scenarioById(id)!, seed, { los: 'grid' }).engine.env(state);
  const counters = statics(env).counters;
  return Object.values(state.pieces).filter((p) => p.loc.kind === 'hex' && ['squad', 'hs', 'crew', 'leader'].includes(counters[p.defId]?.kind ?? '') && inMelee(env, p.loc.hex)).length;
}

it.each(['lma-6', 'lma-10'])('%s: Heuristic 2 attacker against pass and defender against H2, fixCcAttack 0 / 1', async (id) => {
  for (const seat of ['attacker', 'defender'] as Seat[]) {
    for (const flag of FLAGS) {
      const x = zero();
      for (const seed of SEEDS) {
        const g = await play(id, seed, seat, flag);
        for (const k of Object.keys(g) as (keyof Tally)[]) x[k] += g[k];
      }
      console.log(
        `${id} ${seat} [fixCcAttack ${flag}] games=${x.games} wins=${x.wins} capped=${x.capped} meanTurn=${(x.turns / x.games).toFixed(2)} | ccDeclarations=${x.decisions} withAttacks=${x.withAttacks} declinedWithOption=${x.declined} attackersDeclared=${x.attackers} | personnelInMelee(end)=${x.meleeUnitsAtEnd}`,
      );
    }
  }
});
