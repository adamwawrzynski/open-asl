import type { Action, GameState, HexId, QueryEnv, SideId } from '@asl/engine';
import type { BotInit } from '../types';
import { isEndAction } from '../util';
import type { Heuristic2Params } from './params';
import type { TurnPlan } from './plan';

/** State a Heuristic 2 session keeps between decisions (one per session, never shared between games). */
export interface H2Memory {
  /** Non-end actions chosen per `turn|phase` pair of the view (the loop cap). */
  counts: Map<string, number>;
  /** The move whose hexes `visited` holds. */
  moveKey: string;
  /** The hexes the moving stack has been in during the current move. */
  visited: Set<HexId>;
  /** Turret changes per `${turn}|${vehicle}`. */
  turretChanges: Map<string, number>;
  /** The turn plan of the current `${turn}|${attacker}` (see `currentPlan`). */
  plan: TurnPlan | null;
  /** The goal ids the last offensive plan chose (hysteresis of `selectActive`). */
  prevChosen: Set<string>;
  /** Where the own units were when `plan` was built or last refreshed (a change marks a completed move). */
  planSig: string;
  /** Goal hexes of the leaves with a static verb, by `${plan key}|${leaf id}` (see `STATIC_GOAL_VERBS` in plan.ts). */
  staticGoalHexes: Map<string, HexId[]>;
}

export function newMemory(): H2Memory {
  return { counts: new Map(), moveKey: '', visited: new Set(), turretChanges: new Map(), plan: null, prevChosen: new Set(), planSig: '', staticGoalHexes: new Map() };
}

/** Hooks for tests and diagnostics. */
export interface H2Hooks {
  /** Called with the turn plan each time one is built or refreshed. */
  onPlan?: (plan: TurnPlan) => void;
}

/** Everything a handler needs to decide one request. */
export interface H2Context {
  env: QueryEnv;
  view: GameState;
  side: SideId;
  legal: Action[];
  rand: () => number;
  p: Heuristic2Params;
  mem: H2Memory;
  init: BotInit;
  hooks: H2Hooks;
}

/**
 * Whether `a` ends something, for the loop cap of Heuristic 2: the shared `isEndAction` plus `vmove.end` (which
 * `END_TYPES` lacks). Ending a vehicle's move is the narrowest end of a vehicle decision (`narrowestEnd`), so it must
 * not count against the cap: otherwise the cap could be exceeded by the very end actions it forces.
 *
 * NOTE: the test harness (`test/harness.ts`, `maxNonEndPerPair`) uses R1's `isEndAction` only, so it counts `vmove.end`
 * as a NON-end action; on a game with vehicles its per-pair maximum can therefore exceed the cap by the `vmove.end`s.
 * R1's `END_TYPES` is deliberately left alone.
 */
export function isH2End(a: Action): boolean {
  return isEndAction(a) || a.type === 'vmove.end';
}

/** End actions from the narrowest scope to the widest: end the move before the phase. */
const END_ORDER = ['move.end', 'vmove.end', 'defPass', 'endPhase'];

/**
 * The end action with the narrowest scope. A step decision offers both `move.end` and `endPhase` (listed first);
 * ending the phase there would leave every other stack unmoved.
 */
export function narrowestEnd(legal: Action[]): Action | undefined {
  for (const t of END_ORDER) {
    const a = legal.find((x) => x.type === t);
    if (a) return a;
  }
  return legal.find(isEndAction);
}
