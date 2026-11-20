/**
 * The Heuristic 2 policy: a greedy per-decision dispatcher (no search) over the redacted `req.view`, `req.legal`,
 * `statics(env)` and `req.rand`. This is the skeleton: legal by construction, with the rules below in this order
 * (the turn plan and the phase handlers sit between rules 5 and 4).
 *
 *  0.  Setup: any `setup.*` legal action takes the first legal action (custom setup is out of scope).
 *  0b. `length.choose`: the option with the most turns when `secretLengthLongest` holds and this side has a victory
 *      condition of its own, else the option with the fewest turns.
 *  5.  Loop cap (checked first after 0/0b): once this session has chosen `maxActionsPerPhase` non-end actions in the
 *      view's `turn|phase` pair, take the narrowest end action (`vmove.end` counts as an end action, see `isH2End`;
 *      with no end action legal the cap cannot apply and the decision goes on below).
 *  P.  Turn plan (`currentPlan`) and the Prep Fire gate: in the side's own PFPh every fire action (`GATED_FIRE_TYPES`)
 *      whose units (`firingUnits`: firers, SW and weapon holders, directing leaders) include a unit that is not SUPPORT
 *      or HOLD in the plan is removed from `legal`; then `chooseVehicle`, `chooseMove`, `chooseFire` on
 *      that `legal`, the first non-null wins. A throw anywhere in this step is counted (`policyDiagnostics.dispatchErrors`)
 *      and the decision falls through to rules 4 and default, so `choose` never rejects.
 *  4.  Rally: `rally.rally`, `rally.selfRally`, `rally.dmRemove`, then the `rout.step` farthest from the nearest
 *      visible enemy unit.
 *  default: the narrowest end action, else the first legal action.
 */
import type { Action, HexId, Piece, PieceId, QueryEnv, SideId } from '@asl/engine';
import { hexOf, hexOfLoc, secretLengthParams, statics } from '@asl/rules';
import type { BotChoose, BotInit } from '../types';
import { isH2End, narrowestEnd, newMemory } from './context';
import type { H2Context, H2Hooks } from './context';
import { chooseFire } from './fire';
import { chooseMove } from './move';
import type { Heuristic2Params } from './params';
import { currentPlan, hexDistance } from './plan';
import type { TurnPlan } from './plan';
import { chooseVehicle } from './vehicle';

/**
 * Throws the dispatcher swallowed (a bug in step (P) would otherwise reject `choose` and stall the game): `dispatchErrors`
 * counts the decisions whose plan / phase handlers threw and fell through to rally, rout and the default end action.
 * Diagnostic shared state, not part of the bot's behaviour; reset it in tests.
 */
export const policyDiagnostics = { dispatchErrors: 0 };

/** Rally actions in order of preference. */
const RALLY_PREFERENCE = ['rally.rally', 'rally.selfRally', 'rally.dmRemove'];

/** A visible enemy unit on the map (stand-ins included; SW, guns and wrecks are not units). */
function isEnemyUnit(env: QueryEnv, p: Piece, side: SideId): boolean {
  if (p.side === side || p.loc.kind !== 'hex') return false;
  const d = statics(env).counters[p.defId];
  if (!d) return true;
  if (d.kind === 'sw' || d.kind === 'gun') return false;
  return p.tags['wreck'] !== true;
}

/** The `rout.step` whose destination is farthest from the nearest enemy unit (first on ties); undefined if none. */
function bestRoutStep(c: H2Context): Action | undefined {
  const enemies: HexId[] = [];
  for (const id of Object.keys(c.env.state.pieces).sort()) {
    const p = c.env.state.pieces[id]!;
    if (!isEnemyUnit(c.env, p, c.side)) continue;
    const h = hexOf(c.env.state, p);
    if (h !== null) enemies.push(h);
  }
  let best: Action | undefined;
  let bestD = -Infinity;
  for (const a of c.legal) {
    if (a.type !== 'rout.step') continue;
    const to = hexOfLoc(a.to as string);
    let d = Infinity;
    for (const e of enemies) d = Math.min(d, hexDistance(c.env, to, e));
    if (best === undefined || d > bestD) {
      best = a;
      bestD = d;
    }
  }
  return best;
}

/** The `length.choose` to take (rule 0b); undefined when the scenario has no secret length. */
function chooseLength(c: H2Context): Action | undefined {
  const options = secretLengthParams(c.env)?.options;
  if (!options || options.length === 0) return undefined;
  const own = statics(c.env).scenario.victory.some((v) => v.side === c.side);
  const longest = c.p.secretLengthLongest && own;
  let pick = 0;
  options.forEach((o, i) => {
    const t = options[pick]!.turns;
    if (longest ? o.turns > t : o.turns < t) pick = i;
  });
  return c.legal.find((a) => a.type === 'length.choose' && a.option === pick);
}

/**
 * Prep Fire Phase actions that mark the units taking part (they may not move afterwards): the rules' PFPh actions of
 * the attacker `fire`, `fire.ordnance`, `fire.pf` (Panzerfaust), `fire.kindle` and `fire.extinguish` (full-ASL Flame
 * actions; TI). Not exhaustive of every PFPh action: `entrench.attempt` is deliberately not gated, and defensive
 * (`defFire*`, `reactionFire`) and Smoke actions are not PFPh actions.
 */
export const GATED_FIRE_TYPES: readonly string[] = ['fire', 'fire.ordnance', 'fire.pf', 'fire.kindle', 'fire.extinguish'];

/**
 * The units taking part in a gated fire action `a` (sorted, unique): firers and directing leaders alike, since the
 * rules mark a director as having fired too.
 *  - `fire`: `decl.units`, the holders of `decl.sw`, `decl.directors` / `decl.director`;
 *  - `fire.ordnance`: the holder of `shot.weapon` (the vehicle itself for its main armament), `shot.director`;
 *  - `fire.pf`: `pf.unit`, `pf.director`; `fire.kindle`: every attempt's `unit` and `director`;
 *  - `fire.extinguish`: `units`, `director`.
 */
export function firingUnits(env: QueryEnv, a: Action): PieceId[] {
  const holder = (id: PieceId): PieceId => {
    const pc = env.state.pieces[id];
    return pc?.loc.kind === 'held' ? pc.loc.by : id;
  };
  const out: PieceId[] = [];
  const add = (id: unknown) => {
    if (typeof id === 'string') out.push(id);
  };
  switch (a.type) {
    case 'fire': {
      const decl = a.decl as { units?: PieceId[]; sw?: PieceId[]; directors?: PieceId[]; director?: PieceId } | undefined;
      (decl?.units ?? []).forEach(add);
      (decl?.sw ?? []).forEach((w) => add(holder(w)));
      (decl?.directors ?? []).forEach(add);
      add(decl?.director);
      break;
    }
    case 'fire.ordnance': {
      const shot = a.shot as { weapon?: PieceId; director?: PieceId } | undefined;
      if (shot?.weapon !== undefined) add(holder(shot.weapon));
      add(shot?.director);
      break;
    }
    case 'fire.pf': {
      const pf = a.pf as { unit?: PieceId; director?: PieceId } | undefined;
      add(pf?.unit);
      add(pf?.director);
      break;
    }
    case 'fire.kindle':
      for (const at of (a.attempts as { unit?: PieceId; director?: PieceId }[] | undefined) ?? []) {
        add(at.unit);
        add(at.director);
      }
      break;
    case 'fire.extinguish':
      ((a.units as PieceId[] | undefined) ?? []).forEach(add);
      add(a.director);
      break;
  }
  return [...new Set(out)].sort();
}

/**
 * The Prep Fire gate: `legal` without the `GATED_FIRE_TYPES` actions any of whose units (`firingUnits`) is not SUPPORT
 * or HOLD in `plan` (a unit the plan does not know counts as neither). Root cause B of the diagnosis: a unit that prep
 * fires cannot move, so only the fire base may prep fire.
 */
export function pfphGate(env: QueryEnv, plan: TurnPlan, legal: Action[]): Action[] {
  return legal.filter((a) => {
    if (!GATED_FIRE_TYPES.includes(a.type)) return true;
    return firingUnits(env, a).every((u) => {
      const r = plan.byUnit.get(u)?.role;
      return r === 'support' || r === 'hold';
    });
  });
}

export function createHeuristic2Policy(init: BotInit, p: Heuristic2Params, hooks: H2Hooks = {}): (req: BotChoose) => Action {
  const mem = newMemory();

  /** Records `a` against the loop cap of the view's `turn|phase` pair and returns it. */
  function take(c: H2Context, a: Action): Action {
    if (!isH2End(a)) {
      const k = `${c.view.turn}|${c.view.phase}`;
      mem.counts.set(k, (mem.counts.get(k) ?? 0) + 1);
    }
    return a;
  }

  return (req: BotChoose): Action => {
    const first = req.legal[0];
    if (first === undefined) throw new Error('heuristic2: no legal actions');
    const c: H2Context = { env: init.engine.env(req.view), view: req.view, side: init.side, legal: req.legal, rand: req.rand, p, mem, init, hooks };

    // (0) Setup.
    if (c.legal.some((a) => a.type.startsWith('setup.'))) return take(c, first);

    // (0b) Secret game length.
    if (c.legal.some((a) => a.type === 'length.choose')) return take(c, chooseLength(c) ?? first);

    // (5) Loop cap.
    const end = narrowestEnd(c.legal);
    if (end && (mem.counts.get(`${c.view.turn}|${c.view.phase}`) ?? 0) >= p.maxActionsPerPhase) return take(c, end);

    // (P) Turn plan, Prep Fire gate and the phase handlers. A throw here must never reject `choose`: it is counted and
    // the decision falls through to rally, rout and the default end action.
    let legal = c.legal;
    try {
      const plan = currentPlan(c);
      legal = c.view.phase === 'PFPh' && c.view.attacker === c.side ? pfphGate(c.env, plan, c.legal) : c.legal;
      const handled = chooseVehicle(c, plan, legal) ?? chooseMove(c, plan, legal) ?? chooseFire(c, plan, legal);
      if (handled) return take(c, handled);
    } catch {
      policyDiagnostics.dispatchErrors++;
    }

    // (4) Rally and rout.
    for (const t of RALLY_PREFERENCE) {
      const a = c.legal.find((x) => x.type === t);
      if (a) return take(c, a);
    }
    const rout = bestRoutStep(c);
    if (rout) return take(c, rout);

    // (default) End, else the first legal action.
    return take(c, end ?? legal[0] ?? first);
  };
}
