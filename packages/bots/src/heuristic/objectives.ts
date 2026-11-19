import type { HexId, QueryEnv, SideId } from '@asl/engine';
import type { Piece } from '@asl/engine';
import { UNKNOWN_DEF_ID, observeVictory, statics } from '@asl/rules';
import type { VictoryObservation } from '@asl/rules';

/** A set of hexes that matter for a side's victory conditions. */
export interface Objective {
  hexes: HexId[];
  /** The side already controls this objective. */
  held: boolean;
}

/**
 * Condition kinds whose target is an area to clear of enemy units, not a place to stand. For the side that must clear
 * it, standing anywhere in the area achieves nothing (and a stack that starts inside it would have no gradient at
 * all), so the objective is the hexes of the enemy units visible in the area, held once none is visible.
 */
const CLEAR_KINDS: ReadonlySet<string> = new Set(['noGoodOrderEnemyIn', 'clearAreas']);

/** Hex of an on-map piece of another side than `viewer` that the (redacted) view shows as a unit or a "?" stand-in. */
function enemyHex(env: QueryEnv, p: Piece, viewer: SideId): HexId | null {
  if (p.side === viewer || p.loc.kind !== 'hex') return null;
  if (p.defId === UNKNOWN_DEF_ID) return p.loc.hex;
  const d = statics(env).counters[p.defId];
  if (!d || d.kind === 'sw' || d.kind === 'gun' || p.tags['wreck'] === true) return null;
  return p.loc.hex;
}

/** Collect targets of conditions owned by `owner`; `held` is judged from the viewpoint of `viewer`. */
function collect(env: QueryEnv, obs: VictoryObservation, owner: SideId, viewer: SideId, out: Objective[]): void {
  if (obs.side === owner) {
    // Targets cover controlBuildings, controlHexes, noGoodOrderEnemyIn, clearAreas and the exit
    // edge of exitVp/exitForce; kinds without targets contribute nothing here.
    const clearing = owner === viewer && CLEAR_KINDS.has(obs.condition.kind);
    for (const t of obs.targets) {
      if (t.hexes.length === 0) continue;
      if (!clearing) {
        out.push({ hexes: t.hexes, held: t.owner === viewer });
        continue;
      }
      // The holders the rules count (from the redacted view, so visible ones only), plus "?" stand-ins in the area.
      const area = new Set(t.hexes);
      const holders = new Set(t.units);
      const hexes = new Set<HexId>();
      for (const p of Object.values(env.state.pieces)) {
        const h = enemyHex(env, p, viewer);
        if (h !== null && area.has(h) && (holders.has(p.id) || p.defId === UNKNOWN_DEF_ID)) hexes.add(h);
      }
      out.push(hexes.size > 0 ? { hexes: [...hexes], held: false } : { hexes: t.hexes, held: true });
    }
  }
  for (const c of obs.children) collect(env, c, owner, viewer, out);
}

/**
 * Objectives of `side` taken from the scenario's victory conditions. A side whose conditions name no hexes contests
 * the hexes its opponents must take, hold or exit through; with none of those either (casualty or AFV conditions,
 * e.g. demo-armor's `afvLead`), the visible enemy units are the objective.
 */
export function objectivesFor(env: QueryEnv, side: SideId): Objective[] {
  let observed: VictoryObservation[];
  try {
    observed = observeVictory(env);
  } catch {
    // Custom victory modules have no observation adapter: fall back to the visible enemy units.
    observed = [];
  }
  const out: Objective[] = [];
  for (const o of observed) collect(env, o, side, side, out);
  if (out.length > 0) return out;
  // A side without conditions of its own (typically the defender) contests the hexes its
  // opponents must take, hold or exit through.
  for (const o of observed) {
    if (o.side !== side) collect(env, o, o.side, side, out);
  }
  if (out.length > 0) return out;
  const enemies = new Set<HexId>();
  for (const p of Object.values(env.state.pieces)) {
    const h = enemyHex(env, p, side);
    if (h !== null) enemies.add(h);
  }
  return enemies.size > 0 ? [{ hexes: [...enemies], held: false }] : [];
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
