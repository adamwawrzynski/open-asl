import type { HexId, QueryEnv, SideId } from '@asl/engine';
import { observeVictory, statics } from '@asl/rules';
import type { VictoryObservation } from '@asl/rules';

/** A set of hexes that matter for a side's victory conditions. */
export interface Objective {
  hexes: HexId[];
  /** The side already controls this objective. */
  held: boolean;
}

/** Collect targets of conditions owned by `owner`; `held` is judged from the viewpoint of `viewer`. */
function collect(obs: VictoryObservation, owner: SideId, viewer: SideId, out: Objective[]): void {
  if (obs.side === owner) {
    // Targets cover controlBuildings, controlHexes, noGoodOrderEnemyIn, clearAreas and the exit
    // edge of exitVp/exitForce; kinds without targets contribute nothing here.
    for (const t of obs.targets) {
      if (t.hexes.length === 0) continue;
      out.push({ hexes: t.hexes, held: t.owner === viewer });
    }
  }
  for (const c of obs.children) collect(c, owner, viewer, out);
}

/** Objectives of `side` taken from the scenario's victory conditions (no objectives for unknown kinds). */
export function objectivesFor(env: QueryEnv, side: SideId): Objective[] {
  let observed: VictoryObservation[];
  try {
    observed = observeVictory(env);
  } catch {
    // Custom victory modules have no observation adapter: treat as having no objectives.
    return [];
  }
  const out: Objective[] = [];
  for (const o of observed) collect(o, side, side, out);
  if (out.length > 0) return out;
  // A side without conditions of its own (typically the defender) contests the hexes its
  // opponents must take, hold or exit through.
  for (const o of observed) {
    if (o.side !== side) collect(o, o.side, side, out);
  }
  return out;
}

/** Minimum distance from `from` to a hex of an objective not yet held; 0 when there is none. */
export function objectiveDistance(env: QueryEnv, side: SideId, from: HexId): number {
  const { map } = statics(env);
  let best = Infinity;
  for (const o of objectivesFor(env, side)) {
    if (o.held) continue;
    for (const h of o.hexes) best = Math.min(best, map.distance(from, h));
  }
  return Number.isFinite(best) ? best : 0;
}
