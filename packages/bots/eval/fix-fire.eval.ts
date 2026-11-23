/**
 * [FIX-003] [FIX-004] Integration check of `fixOwnMeleeFire` and `fixSmallArmsVsVehicles` (opt-in, a few games): Heuristic 2 as
 * the attacker of lma-10 and lma-4 against `pass`, 4 seeds, with both flags 0, each flag alone and both flags 1. Per
 * configuration (summed over the seeds) it reports
 *  - own-Melee fire: the H2 shots (`fire`, `defFire`, ordnance) at a Melee Location that holds own personnel, the own units in
 *    those Locations, and how many of them the shot broke or eliminated (own state before the shot against the next decision);
 *  - small arms at a vehicle-only Location: the infantry/MG shots (`fire`, `defFire`) at a Location whose only occupants are
 *    enemy vehicles, of which how many were at a Buttoned Up vehicle (no effect by the rules) and in how many a vehicle's
 *    state changed at all (a tag changed or the counter was eliminated);
 *  - the games: wins, mean final Turn.
 * Run from `packages/bots`, in the background:
 *   nice -n 10 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/fix-fire.eval.ts
 */
import { it } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { hashValue } from '@asl/engine';
import type { GameState, PieceId, SideId } from '@asl/engine';
import { hexOfLoc, inMelee, isBroken, isCe, statics } from '@asl/rules';
import type { FireDeclaration, OrdnanceShot } from '@asl/rules';
import { makeHeuristic2Bot, passBot } from '../src';
import type { BotRuntime } from '../src';
import { attackerOf, playMatch } from '../test/harness';
import type { MatchRecord } from '../test/harness';

const SEEDS = ['d0', 'd1', 'd2', 'd3'];
const CONFIGS = [
  { name: 'flags 0', over: { fixOwnMeleeFire: 0, fixSmallArmsVsVehicles: 0 } },
  { name: 'ownMelee 1', over: { fixOwnMeleeFire: 1, fixSmallArmsVsVehicles: 0 } },
  { name: 'smallArms 1', over: { fixOwnMeleeFire: 0, fixSmallArmsVsVehicles: 1 } },
  { name: 'both 1', over: { fixOwnMeleeFire: 1, fixSmallArmsVsVehicles: 1 } },
];

interface Tally {
  games: number;
  wins: number;
  turns: number;
  /** Shots at a Melee Location holding own personnel; the own units there; those broken (newly) and eliminated by the shot. */
  meleeShots: number;
  meleeOwnUnits: number;
  ownBroken: number;
  ownEliminated: number;
  /** Shots at a Location holding only enemy vehicles; those at a Buttoned Up one (no effect by the rules); those that changed a vehicle. */
  vehShots: number;
  vehShotsBu: number;
  vehShotsEffect: number;
}
const zero = (): Tally => ({ games: 0, wins: 0, turns: 0, meleeShots: 0, meleeOwnUnits: 0, ownBroken: 0, ownEliminated: 0, vehShots: 0, vehShotsBu: 0, vehShotsEffect: 0 });

interface Pending {
  own: PieceId[];
  vehicles: { id: PieceId; before: string }[];
  ownBroken: Set<PieceId>;
}

async function play(id: string, seed: string, over: Record<string, number>): Promise<{ m: MatchRecord; t: Tally }> {
  const sc = scenarioById(id)!;
  const att = attackerOf(sc);
  const { engine } = newGame(sc, seed, { los: 'grid' });
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === att ? makeHeuristic2Bot(over) : passBot;
  const t = zero();
  let pending: Pending | null = null;
  const settle = (st: GameState): void => {
    if (!pending) return;
    for (const u of pending.own) {
      const p = st.pieces[u];
      if (!p || p.loc.kind === 'eliminated') t.ownEliminated++;
      else if (isBroken(p) && !pending.ownBroken.has(u)) t.ownBroken++;
    }
    for (const v of pending.vehicles) {
      const p = st.pieces[v.id];
      if (!p || p.loc.kind === 'eliminated' || JSON.stringify(p.tags) !== v.before) {
        t.vehShotsEffect++;
        break;
      }
    }
    pending = null;
  };
  const m = await playMatch({
    scenario: sc,
    seed,
    bots,
    onDecision: (ev) => {
      settle(ev.real);
      if (ev.side !== att) return;
      const a = ev.action;
      const isFire = a.type === 'fire' || a.type === 'defFire';
      const isOrd = a.type === 'fire.ordnance' || a.type === 'defFire.ordnance';
      if (!isFire && !isOrd) return;
      const env = engine.env(ev.real);
      const counters = statics(env).counters;
      const target = isFire ? (a.decl as FireDeclaration).target : (a.shot as OrdnanceShot).target;
      const here = Object.values(ev.real.pieces).filter((p) => p.loc.kind === 'hex' && p.loc.hex === hexOfLoc(target));
      const personnel = (k: string | undefined) => k === 'squad' || k === 'hs' || k === 'crew' || k === 'leader';
      const own = here.filter((p) => p.side === att && personnel(counters[p.defId]?.kind));
      if (inMelee(env, target) && own.length > 0) {
        t.meleeShots++;
        t.meleeOwnUnits += own.length;
        pending = { own: own.map((p) => p.id), vehicles: [], ownBroken: new Set(own.filter((p) => isBroken(p)).map((p) => p.id)) };
      } else if (isFire && here.length > 0 && here.every((p) => p.side !== att && counters[p.defId]?.kind === 'vehicle' && p.tags['wreck'] !== true)) {
        t.vehShots++;
        if (here.every((p) => !isCe(p))) t.vehShotsBu++;
        pending = { own: [], vehicles: here.map((p) => ({ id: p.id, before: JSON.stringify(p.tags) })), ownBroken: new Set() };
      }
    },
  });
  t.games = 1;
  t.wins = m.winner === att ? 1 : 0;
  t.turns = m.finalTurn;
  return { m, t };
}

const firstDiff = (a: MatchRecord, b: MatchRecord): number => {
  const n = Math.max(a.actions.length, b.actions.length);
  for (let i = 0; i < n; i++) if (!a.actions[i] || !b.actions[i] || hashValue(a.actions[i]!) !== hashValue(b.actions[i]!)) return i;
  return -1;
};

it.each(['lma-10', 'lma-4'])('%s: Heuristic 2 attacker against pass, flags 0 / each / both 1', async (id) => {
  const totals = CONFIGS.map(() => zero());
  for (const seed of SEEDS) {
    const games: { m: MatchRecord; t: Tally }[] = [];
    for (const c of CONFIGS) games.push(await play(id, seed, c.over));
    games.forEach((g, i) => {
      for (const k of Object.keys(g.t) as (keyof Tally)[]) totals[i]![k] += g.t[k];
    });
    console.log(`${id} ${seed} | winners ${games.map((g) => g.m.winner).join('/')} | firstDiff vs flags 0: ${games.slice(1).map((g) => firstDiff(games[0]!.m, g.m)).join('/')}`);
  }
  for (const [i, c] of CONFIGS.entries()) {
    const x = totals[i]!;
    console.log(
      `${id} [${c.name}] games=${x.games} wins=${x.wins} meanTurn=${(x.turns / x.games).toFixed(2)} | own-Melee fire: shots=${x.meleeShots} ownUnitsInHex=${x.meleeOwnUnits} ownBroken=${x.ownBroken} ownEliminated=${x.ownEliminated} | small arms at vehicle-only hex: shots=${x.vehShots} atBU=${x.vehShotsBu} withAnyEffect=${x.vehShotsEffect}`,
    );
  }
});
