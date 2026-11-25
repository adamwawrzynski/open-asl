/**
 * [FIX-001] Integration check of `fixVehicleInTarget` (opt-in, a few games): Heuristic 2 as the attacker of lma-4 and sk-s33
 * against `pass`, flag 0 and flag 1 on the same seeds. Per game: winner, final turn, steps, the first diverging action
 * index between the two flag values, and the first Turn in which an own personnel unit stands in a target-building hex that
 * holds an own vehicle (lma-4: uH7, the one-hex building a Cromwell holds from Turn 2). Run from `packages/bots`, in the background:
 *   nice -n 10 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/fix-vehicle-target.eval.ts
 */
import { it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { hashValue } from '@asl/engine';
import type { GameState, SideId } from '@asl/engine';
import { statics } from '@asl/rules';
import { makeHeuristic2Bot, passBot } from '../src';
import type { BotRuntime } from '../src';
import { attackerOf, playMatch } from '../test/harness';
import type { MatchRecord } from '../test/harness';

const SEEDS = ['d0', 'd1', 'd2', 'd3'];
/** The one-hex target building of lma-4 that a lone tank holds in the records. */
const LMA4_TARGET = 'uH7';

interface Game {
  m: MatchRecord;
  /** First Turn an own personnel unit stood in a hex holding an own vehicle in the lma-4 target (null: never; undefined: not lma-4). */
  infantryJoinsTank: number | null | undefined;
}

async function play(id: string, seed: string, flag: 0 | 1): Promise<Game> {
  const sc = scenarioById(id)!;
  const att = attackerOf(sc);
  const bots: Record<SideId, BotRuntime> = {};
  const { engine } = newGame(sc, seed, { los: 'grid' });
  for (const s of sc.sides) bots[s.side] = s.side === att ? makeHeuristic2Bot({ fixVehicleInTarget: flag }) : passBot;
  let joins: number | null = null;
  const m = await playMatch({
    scenario: sc,
    seed,
    bots,
    onDecision: (ev) => {
      if (id !== 'lma-4' || joins !== null) return;
      const st: GameState = ev.real;
      const counters = statics(engine.env(st)).counters;
      let tank = false;
      let inf = false;
      for (const p of Object.values(st.pieces)) {
        if (p.side !== att || p.loc.kind !== 'hex' || p.loc.hex !== LMA4_TARGET) continue;
        const k = counters[p.defId]?.kind;
        if (k === 'vehicle' && p.tags['wreck'] !== true) tank = true;
        else if (k === 'squad' || k === 'hs' || k === 'leader' || k === 'crew') inf = true;
      }
      if (tank && inf) joins = st.turn;
    },
  });
  return { m, infantryJoinsTank: id === 'lma-4' ? joins : undefined };
}

const firstDiff = (a: MatchRecord, b: MatchRecord): number => {
  const n = Math.max(a.actions.length, b.actions.length);
  for (let i = 0; i < n; i++) if (!a.actions[i] || !b.actions[i] || hashValue(a.actions[i]!) !== hashValue(b.actions[i]!)) return i;
  return -1;
};

it.each(['lma-4', 'sk-s33'])('%s: flag 0 vs flag 1 against pass', async (id) => {
  for (const seed of SEEDS) {
    const off = await play(id, seed, 0);
    const on = await play(id, seed, 1);
    const row = (g: Game) => `winner=${g.m.winner} reason=${g.m.reason} turn=${g.m.finalTurn} steps=${g.m.steps} infantryJoinsTank=${g.infantryJoinsTank}`;
    console.log(`${id} ${seed} | flag0: ${row(off)} | flag1: ${row(on)} | firstDiff=${firstDiff(off.m, on.m)}`);
  }
});
