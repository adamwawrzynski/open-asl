import type { Action, GameState, HexId, QueryEnv, SideId } from '@asl/engine';
import type { BotInit } from '../types';
import { isEndAction } from '../util';
import type { Heuristic2Params } from './params';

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
}

export function newMemory(): H2Memory {
  return { counts: new Map(), moveKey: '', visited: new Set(), turretChanges: new Map() };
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
