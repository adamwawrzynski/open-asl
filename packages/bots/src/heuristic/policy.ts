/**
 * The heuristic R1 policy (M1 design 4.4): greedy one-decision scoring, no search.
 *
 * Order of the rules applied to one decision (`req.legal`, computed by the caller from the real state; the policy only
 * reads the redacted `req.view`):
 *  0. Setup: when any legal action is a `setup.*` one, take the first legal action (custom setup is out of scope).
 *  5. Loop cap (checked first): once this session has chosen `maxActionsPerPhase` non-end actions in the view's
 *     `(turn, phase)` pair, take the narrowest legal end action (as in rule 3) if there is one. Only non-end actions
 *     count, so ending a move (`move.end`) does not eat the budget. The pair is the one the brief names: the phases of
 *     both Player Turns of a Game Turn share one budget (the defender's First Fire in the opponent's MPh counts
 *     against the same `MPh` pair as its own movement). Decisions without an end action (Rout, Close Combat) cannot
 *     be capped and do not need to be: the rules end them.
 *  1. Score every legal action with `scoreMoveAction` / `scoreFireAction`.
 *  2. Take the best score strictly above `p.endBelow`; ties go to the deterministic secondary key below, then to
 *     `req.rand` (called only when a tie remains, so the bot's RNG stream depends only on the game).
 *  3. Otherwise end, with the narrowest end action legal (`move.end`, then `defPass`, then `endPhase`): a step
 *     decision lists `endPhase` first, and taking it would end the Movement Phase with only one stack moved. With no
 *     end action, take the best scored action.
 *  4. Decisions with nothing scored: the fixed preference `rally.rally`, `rally.selfRally`, `rally.dmRemove`, then the
 *     `rout.step` farthest from the nearest enemy unit, then the narrowest end action (as in rule 3), then the first
 *     legal action. (The brief says "first legal": the rules list `endPhase` first, so that is the same except in a
 *     step decision with no step left, where `move.end` is the right end.)
 *
 * Design decisions (Task 4-6 review notes):
 *  - Objectives are computed once per decision (`objectivesFor`) and passed to every `scoreMoveAction` call.
 *  - `move.start` scores a constant, so equal starts tie: the secondary key prefers the stack nearest to an unmet
 *    objective (hex distance from the stack's first unit; an off-board stack uses its entry hex); `rand` decides
 *    only among stacks at the same distance.
 *  - Off-board stacks (reinforcements, entering units): `scoreMoveAction` cannot place them (`hexOf` is null) and
 *    scores their `move.start` below `endBelow`, so they would never enter. The policy scores such a start as a start
 *    with something to gain (`endBelow + wObjective / 2`, the same value `scoreMoveAction` gives a map stack with an
 *    unheld objective left): units kept off board are lost to the scenario.
 *  - Back-and-forth shuffles: steps are scored by absolute destination value, so cover/cohesion bonuses larger than
 *    `wObjective` could make a stack oscillate. The policy remembers every hex the moving stack has been in during
 *    the current move (keyed by turn, phase, attacker and the stack's starting units) and refuses steps into any of
 *    them, which also forbids level changes inside the current hex. A move therefore visits each hex at most once
 *    and always ends; rule 5 remains the hard backstop for everything else.
 *  - Fire scales: infantry fire (`fire`, `defFire`) scores `wFire` x expected IFT severity in [0, 5]; ordnance
 *    (`fire.ordnance`, `defFire.ordnance`) scores `wFire` x FP / (1 + range) with no To Hit probability. Ordnance
 *    scores are mapped onto the infantry scale by `ORDNANCE_SCALE` (1/3: roughly a 50 % To Hit chance times the
 *    severity a hit of that FP yields at typical DRMs, e.g. 12 FP at range 3 gives 3 raw, ~1 normalised) and capped
 *    at `wFire x ORDNANCE_CAP` (2.5, half the IFT maximum: a shot that must hit first is never worth more than half
 *    a sure KIA). Infantry scores are used as they are.
 *  - Entering units: while the moving stack is off board (`MoveState.hex` null), the policy takes its best step onto
 *    the map whatever it scores (a step into the map often scores below `endBelow` because of the exposure penalty),
 *    since a stack that ends its move off board is eliminated by the rules (seen in lma-10 and sk-s29: the whole
 *    attacking force lost at the end of Turn 1).
 *  - Every objective held: `scoreMoveAction` gives `move.start` a score just below `endBelow`, so the stack stays;
 *    fire still scores above `endBelow` and is taken.
 *  - A scoring function that throws on a (redacted) view, or returns NaN or an infinite score, leaves that action
 *    unscored instead of failing the game. (The only infinite score the policy itself uses is `-Infinity` for a step
 *    back into a visited hex, applied before the scoring functions run.)
 *  - Objectives come from `objectivesFor`, which turns "clear the enemy from this area" conditions into the hexes of
 *    the visible enemy units in the area and falls back to the visible enemy units for sides whose conditions name no
 *    hexes. Before that fix the sk-s7 attacker had distance 0 everywhere (its whole start area was "the objective")
 *    and never moved.
 *
 * Known gaps, left for R2:
 *  - Vehicles never move: `vmove.*` actions are unscored and fall through to the end action.
 *  - Prep Fire versus movement: every unit with a positive fire score prep-fires, and a unit that fired in the PFPh may
 *    not move in the MPh. In demo-armor the enemy is in LOS from the start, so the American infantry fires every turn
 *    and never moves (and the vehicles cannot move at all, see above).
 */
import { cubeDistance } from '@asl/engine';
import type { Action, HexId, Piece, PieceId, QueryEnv, SideId } from '@asl/engine';
import { hexOf, hexOfLoc, statics } from '@asl/rules';
import type { MoveState } from '@asl/rules';
import type { BotChoose, BotInit } from '../types';
import { isEndAction } from '../util';
import type { HeuristicParams } from './params';
import { objectivesFor } from './objectives';
import type { Objective } from './objectives';
import { scoreMoveAction } from './moveScore';
import { scoreFireAction } from './fireScore';

/** Raw ordnance score -> infantry fire scale (see the file header). */
export const ORDNANCE_SCALE = 1 / 3;
/** Cap of a normalised ordnance score, in units of `wFire` (see the file header). */
export const ORDNANCE_CAP = 2.5;
/** Rally actions in order of preference (rule 4). */
const RALLY_PREFERENCE = ['rally.rally', 'rally.selfRally', 'rally.dmRemove'];
/** Scores closer than this are a tie. */
const EPS = 1e-9;
/** Key under which the movement module keeps the moving stack. */
const MOVE_KEY = 'sk1.move';

/** Distance between two hexes, offboard hexes included; Infinity if either is unknown. */
function hexDistance(env: QueryEnv, a: HexId, b: HexId): number {
  const { map } = statics(env);
  const ha = map.hex(a) ?? map.offboardHex(a);
  const hb = map.hex(b) ?? map.offboardHex(b);
  if (!ha || !hb) return Infinity;
  return cubeDistance(ha.cube, hb.cube);
}

/** The hex a piece stands in, or its off-board entry hex; null when neither is known. */
function pieceHex(env: QueryEnv, p: Piece): HexId | null {
  const h = hexOf(env.state, p);
  if (h !== null) return h;
  return p.loc.kind === 'offboard' ? (p.loc.hex ?? null) : null;
}

/** Distance from `from` to the nearest hex of an unheld objective; Infinity when none is left. */
function objectiveGap(env: QueryEnv, objectives: Objective[], from: HexId | null): number {
  if (from === null) return Infinity;
  let best = Infinity;
  for (const o of objectives) {
    if (o.held) continue;
    for (const h of o.hexes) best = Math.min(best, hexDistance(env, from, h));
  }
  return best;
}

function isEnemyUnit(env: QueryEnv, p: Piece, side: SideId): boolean {
  if (p.side === side || p.loc.kind !== 'hex') return false;
  const d = statics(env).counters[p.defId];
  if (!d) return true;
  if (d.kind === 'sw' || d.kind === 'gun') return false;
  return p.tags['wreck'] !== true;
}

/** The `rout.step` whose destination is farthest from the nearest enemy unit (first on ties); undefined if none. */
function bestRoutStep(env: QueryEnv, side: SideId, legal: Action[]): Action | undefined {
  const enemies: HexId[] = [];
  for (const p of Object.values(env.state.pieces)) {
    if (!isEnemyUnit(env, p, side)) continue;
    const h = hexOf(env.state, p);
    if (h !== null) enemies.push(h);
  }
  let best: Action | undefined;
  let bestD = -Infinity;
  for (const a of legal) {
    if (a.type !== 'rout.step') continue;
    const to = hexOfLoc(a.to as string);
    let d = Infinity;
    for (const e of enemies) d = Math.min(d, hexDistance(env, to, e));
    if (best === undefined || d > bestD) {
      best = a;
      bestD = d;
    }
  }
  return best;
}

/** The units of a `move.start`, as pieces of the view. */
function startPieces(env: QueryEnv, a: Action): Piece[] {
  const units = (a.units as PieceId[] | undefined) ?? [];
  return units.map((u) => env.state.pieces[u]).filter((p): p is Piece => p !== undefined);
}

/** A score as it is, or null (unscored) when it is NaN or infinite, so a broken score can never win or poison a tie. */
function finite(x: number): number | null {
  return Number.isFinite(x) ? x : null;
}

/** End actions from the narrowest scope to the widest: end the move before the phase. */
const END_ORDER = ['move.end', 'defPass', 'endPhase'];

/**
 * The end action to take: the one with the narrowest scope. A step decision offers both `move.end` and `endPhase`
 * (listed first); ending the phase there would leave every other stack unmoved.
 */
function narrowestEnd(legal: Action[]): Action | undefined {
  for (const t of END_ORDER) {
    const a = legal.find((x) => x.type === t);
    if (a) return a;
  }
  return legal.find(isEndAction);
}

export function createHeuristicPolicy(init: BotInit, params: HeuristicParams): (req: BotChoose) => Action {
  const side = init.side;
  /** Non-end actions chosen per `turn|phase` pair of the view (rule 5). */
  const counts = new Map<string, number>();
  /** The move whose hexes `visited` holds, and those hexes. */
  let moveKey = '';
  let visited = new Set<HexId>();

  function count(view: BotChoose['view'], a: Action): Action {
    if (!isEndAction(a)) {
      const k = `${view.turn}|${view.phase}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return a;
  }

  /** Score of one action, normalised to a common scale; null when the action is not scored. */
  function score(env: QueryEnv, a: Action, objectives: Objective[]): number | null {
    try {
      if (a.type === 'move.start' && startPieces(env, a).some((p) => p.loc.kind === 'offboard')) {
        return params.endBelow + params.wObjective * 0.5;
      }
      if (a.type === 'move.step' && visited.has(hexOfLoc(a.to as string))) return -Infinity;
      const m = scoreMoveAction(env, side, a, params, objectives);
      if (m !== null) return finite(m);
      const f = scoreFireAction(env, side, a, params);
      if (f === null) return null;
      if (a.type === 'fire.ordnance' || a.type === 'defFire.ordnance') return finite(Math.min(f * ORDNANCE_SCALE, params.wFire * ORDNANCE_CAP));
      return finite(f);
    } catch {
      return null;
    }
  }

  /** Secondary tie-break key (lower is better): a `move.start` stack's distance to an unmet objective. */
  function secondary(env: QueryEnv, a: Action, objectives: Objective[]): number {
    if (a.type !== 'move.start') return 0;
    const first = startPieces(env, a)[0];
    return objectiveGap(env, objectives, first ? pieceHex(env, first) : null);
  }

  /** The best-scored action; ties go to `secondary`, then to `rand` (called only when a tie remains). */
  function pickBest(env: QueryEnv, scored: { a: Action; s: number }[], objectives: Objective[], rand: () => number): Action {
    let best = -Infinity;
    for (const x of scored) best = Math.max(best, x.s);
    let ties = scored.filter((x) => x.s >= best - EPS).map((x) => x.a);
    if (ties.length > 1) {
      const keys = ties.map((a) => secondary(env, a, objectives));
      const min = Math.min(...keys);
      ties = ties.filter((_, i) => keys[i] === min);
    }
    return ties.length > 1 ? ties[Math.min(ties.length - 1, Math.floor(rand() * ties.length))]! : ties[0]!;
  }

  /** Track the hexes of the current move (see the file header). */
  function trackMove(env: QueryEnv, legal: Action[]): void {
    const ms = env.state.ext[MOVE_KEY] as MoveState | undefined;
    if (!ms || !legal.some((a) => a.type === 'move.step')) return;
    const key = `${env.state.turn}|${env.state.phase}|${env.state.attacker}|${(ms.started ?? ms.units).join(',')}`;
    if (key !== moveKey) {
      moveKey = key;
      visited = new Set();
    }
    const here = ms.hex ?? ms.off ?? null;
    if (here !== null) visited.add(here);
  }

  return (req: BotChoose): Action => {
    const { view, legal, rand } = req;
    const first = legal[0];
    if (first === undefined) throw new Error('heuristic: no legal actions');
    const end = narrowestEnd(legal);

    // (0) Setup.
    if (legal.some((a) => a.type.startsWith('setup.'))) return count(view, first);

    // (5) Loop cap.
    if (end && (counts.get(`${view.turn}|${view.phase}`) ?? 0) >= params.maxActionsPerPhase) return count(view, end);

    // (1) Scores.
    const env = init.engine.env(view);
    trackMove(env, legal);
    let objectives: Objective[] = [];
    try {
      objectives = objectivesFor(env, side);
    } catch {
      objectives = [];
    }
    const scored: { a: Action; s: number }[] = [];
    for (const a of legal) {
      if (isEndAction(a)) continue;
      const s = score(env, a, objectives);
      if (s !== null) scored.push({ a, s });
    }

    // An off-board stack (entering units) steps onto the map whatever the step scores: ending its move off board
    // leaves it to be eliminated by the rules.
    const ms = env.state.ext[MOVE_KEY] as MoveState | undefined;
    if (ms && ms.hex === null) {
      const { map } = statics(env);
      const entering = scored.filter((x) => x.a.type === 'move.step' && x.s > -Infinity && map.hex(hexOfLoc(x.a.to as string)) !== undefined);
      if (entering.length > 0) return count(view, pickBest(env, entering, objectives, rand));
    }

    if (scored.length > 0) {
      let best = -Infinity;
      for (const x of scored) best = Math.max(best, x.s);
      // (2) Best above endBelow; (3) otherwise end; with no end, the best anyway.
      if (best > params.endBelow || !end) return count(view, pickBest(env, scored, objectives, rand));
      return count(view, end);
    }

    // (4) Nothing scored: fixed preferences.
    for (const t of RALLY_PREFERENCE) {
      const a = legal.find((x) => x.type === t);
      if (a) return count(view, a);
    }
    const rout = bestRoutStep(env, side, legal);
    if (rout) return count(view, rout);
    return count(view, end ?? first);
  };
}
