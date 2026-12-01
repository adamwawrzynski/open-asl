/**
 * The state evaluation of the search bots (EVL-001, EVL-002), version 2: a weighted sum of three differences between the
 * two sides, goal progress (P), material (M) and approach to the target hexes (A), in [-1, 1]. Version 1 (goal progress
 * only; its validity gate failed) is kept as `evaluateProgress`. A finished game is read from the engine outcome.
 * Pure: no random numbers, no clock, no state kept between calls, the view is never mutated.
 */
import { isBroken, isPersonnelDef, observeVictory, otherSide, squadEquivalentsLost, statics } from '@asl/rules';
import type { VictoryCondition, VictoryObservation } from '@asl/rules';
import type { Engine, GameState, HexId, QueryEnv, SideId } from '@asl/engine';
import { buildGoalTree } from '../heuristic2/vc';
import type { GoalTree } from '../heuristic2/vc';
import { hexDistance } from '../heuristic2/plan';

/** The fixed weights of the three terms (EVL-001); never to be changed after records for the second gate exist. */
const W_PROGRESS = 0.4;
const W_MATERIAL = 0.3;
const W_APPROACH = 0.3;
/** Distance (hexes) at which the approach quantity has fallen to one half. */
const APPROACH_SCALE = 5;

const clip = (x: number): number => Math.min(1, Math.max(-1, x));

/**
 * The progress in [0, 1] of a goal tree: its roots are an OR, so the best root. A side without a goal tree (no roots,
 * e.g. a pure defender) has progress 0.
 */
export function progressOf(tree: GoalTree): number {
  let best = 0;
  for (const r of tree.roots) if (Number.isFinite(r.progress) && r.progress > best) best = r.progress;
  return Math.min(1, best);
}

/** The per-side quantities, each in [0, 1]: goal progress `p`, loss fraction `l` and approach `a`. */
export interface SideQuantities {
  p: number;
  l: number;
  a: number;
}

/** The three terms of the evaluation for a side, each a difference of per-side quantities. */
export interface EvaluationTerms {
  /** Own goal progress minus the opponent's. */
  P: number;
  /** The opponent's loss fraction minus the side's own. */
  M: number;
  /** Own approach to the target hexes minus the opponent's. */
  A: number;
}

const NO_QUANTITIES: SideQuantities = { p: 0, l: 0, a: 0 };

/** Squad equivalents (squad 1, half-squad and crew 1/2) a side starts the scenario with, reinforcements included. */
export function initialSquadEquivalents(env: QueryEnv, side: SideId): number {
  const { scenario, counters } = statics(env);
  let se = 0;
  for (const f of scenario.forces) {
    if (f.side !== side) continue;
    for (const u of f.units) {
      const d = counters[u.def];
      if (d && (d.kind === 'squad' || d.kind === 'hs' || d.kind === 'crew')) se += (d.kind === 'squad' ? 1 : 0.5) * u.count;
    }
  }
  return se;
}

/** The hexes among the targets of the victory conditions of `side` (composite conditions included); other targets have none. */
function targetHexes(env: QueryEnv, observations: VictoryObservation[], side: SideId): HexId[] {
  const { map } = statics(env);
  const out = new Set<HexId>();
  const walk = (o: VictoryObservation): void => {
    if (o.side === side) for (const t of o.targets) for (const h of t.hexes) if (map.hex(h) ?? map.offboardHex(h)) out.add(h);
    for (const c of o.children) walk(c);
  };
  for (const o of observations) walk(o);
  return [...out].sort();
}

/**
 * `1 / (1 + d / 5)` with `d` the mean distance of the side's personnel (leaders included; guns, vehicles, weapons and
 * markers excluded) on the map, neither broken nor eliminated, to the nearest target hex; 0 without a target hex or
 * without such a unit.
 */
function approachOf(env: QueryEnv, observations: VictoryObservation[], side: SideId): number {
  const targets = targetHexes(env, observations, side);
  if (targets.length === 0) return 0;
  const { map, counters } = statics(env);
  let sum = 0;
  let n = 0;
  for (const p of Object.values(env.state.pieces)) {
    if (p.side !== side || p.loc.kind !== 'hex' || !map.hex(p.loc.hex) || isBroken(p)) continue;
    const def = counters[p.defId];
    if (!def || !isPersonnelDef(def)) continue;
    let d = Infinity;
    for (const t of targets) d = Math.min(d, hexDistance(env, p.loc.hex, t));
    sum += d;
    n++;
  }
  return n === 0 ? 0 : 1 / (1 + sum / n / APPROACH_SCALE);
}

function quantitiesOf(env: QueryEnv, observations: VictoryObservation[], side: SideId): SideQuantities {
  const initial = initialSquadEquivalents(env, side);
  return {
    p: progressOf(buildGoalTree(env, side)),
    l: initial > 0 ? Math.min(1, squadEquivalentsLost(env, side) / initial) : 0,
    a: approachOf(env, observations, side),
  };
}

/** Whether a victory condition, or one nested in an `all` / `any`, is a `custom` one (the rules cannot observe it). */
const hasCustom = (vc: VictoryCondition): boolean => vc.kind === 'custom' || ((vc.kind === 'all' || vc.kind === 'any') && vc.of.some(hasCustom));

/**
 * The observations of the scenario's victory conditions. Only a scenario with a `custom` condition, which the rules cannot
 * observe, is answered with no observations (so no target hexes); any other failure is a bug and is not swallowed, since it
 * would silently turn the approach term off.
 */
function observationsOf(env: QueryEnv): VictoryObservation[] {
  try {
    return observeVictory(env);
  } catch (e) {
    if (statics(env).scenario.victory.some(hasCustom)) return [];
    throw e;
  }
}

/** The per-side quantities `p`, `l` and `a` of `side` in `view` (EVL-001). `engine` only supplies the query environment. */
export function sideQuantities(view: GameState, side: SideId, engine: Engine): SideQuantities {
  const env = engine.env(view);
  return quantitiesOf(env, observationsOf(env), side);
}

/** The terms `P`, `M` and `A` of `side` in `view` (EVL-001); the view is taken as not finished. */
export function evaluationTerms(view: GameState, side: SideId, engine: Engine): EvaluationTerms {
  const env = engine.env(view);
  const observations = observationsOf(env);
  const own = quantitiesOf(env, observations, side);
  // No opponent (a one-sided position) means no opponent quantities: all 0.
  const other = otherSide(view, side);
  const opponent = other === undefined ? NO_QUANTITIES : quantitiesOf(env, observations, other);
  return { P: own.p - opponent.p, M: opponent.l - own.l, A: own.a - opponent.a };
}

/** Value of a finished game for `side` (+1 won, -1 lost, 0 a draw) from the engine outcome, null while it is running. */
export function terminalValue(view: GameState, side: SideId): number | null {
  if (!view.result) return null;
  const w = view.result.winner;
  return w === null || w === undefined ? 0 : w === side ? 1 : -1;
}

/**
 * Value of `view` for `side` in [-1, 1]: +1 when `side` has won, -1 when it has lost, 0 for a draw (from
 * `view.result`, the engine outcome); otherwise `clip(0.4 P + 0.3 M + 0.3 A)` (see `evaluationTerms`). `engine`
 * supplies the query environment the goal tree and the victory observation read the view through; it is not mutated.
 */
export function evaluate(view: GameState, side: SideId, engine: Engine): number {
  const done = terminalValue(view, side);
  if (done !== null) return done;
  const { P, M, A } = evaluationTerms(view, side, engine);
  return clip(W_PROGRESS * P + W_MATERIAL * M + W_APPROACH * A);
}

/**
 * The first version of the evaluation, kept for reference (its gate failed, AUC 0.636): the progress of `side` minus the
 * progress of its opponent, in [-1, 1]; a finished game is valued as in `evaluate`.
 */
export function evaluateProgress(view: GameState, side: SideId, engine: Engine): number {
  const done = terminalValue(view, side);
  if (done !== null) return done;
  const env = engine.env(view);
  const other = otherSide(view, side);
  // No opponent (a one-sided position) means no opponent goal tree: progress 0.
  const opponent = other === undefined ? 0 : progressOf(buildGoalTree(env, other));
  return clip(progressOf(buildGoalTree(env, side)) - opponent);
}
