import { cubeDistance } from '@asl/engine';
import type { Action, HexId, Piece, PieceId, QueryEnv, SideId } from '@asl/engine';
import { hexOf, hexOfLoc, isGroundLoc, statics, unitsInHex } from '@asl/rules';
import type { MoveState } from '@asl/rules';
import type { HeuristicParams } from './params';
import { objectivesFor } from './objectives';
import type { Objective } from './objectives';

/** Enemy units within this many hexes of a destination count against it. */
const EXPOSURE_RANGE = 6;
/** Share of `wObjective` that starting a move earns when the stack is not yet at its objective. */
const START_SHARE = 0.5;
/** Key under which the movement module keeps the moving stack (`sk1.move`). */
const MOVE_KEY = 'sk1.move';

/** Distance between two hexes, offboard hexes included (the map's own `distance` rejects those); Infinity if unknown. */
function hexDistance(env: QueryEnv, a: HexId, b: HexId): number {
  const { map } = statics(env);
  const ha = map.hex(a) ?? map.offboardHex(a);
  const hb = map.hex(b) ?? map.offboardHex(b);
  if (!ha || !hb) return Infinity;
  return cubeDistance(ha.cube, hb.cube);
}

/** Minimum distance from `from` to a hex of an objective not yet held; null when no objective is left to reach. */
function gradient(env: QueryEnv, objectives: Objective[], from: HexId): number | null {
  let best = Infinity;
  for (const o of objectives) {
    if (o.held) continue;
    for (const h of o.hexes) best = Math.min(best, hexDistance(env, from, h));
  }
  return Number.isFinite(best) ? best : null;
}

/** Whether `hex` is part of an objective the side already holds. */
function onHeld(objectives: Objective[], hex: HexId | null): boolean {
  return hex !== null && objectives.some((o) => o.held && o.hexes.includes(hex));
}

function isEnemyUnit(env: QueryEnv, p: Piece, side: SideId): boolean {
  if (p.side === side || p.loc.kind !== 'hex') return false;
  const d = statics(env).counters[p.defId];
  // Unknown (redacted) counters count as units; weapons lying around and wrecks do not.
  if (!d) return true;
  if (d.kind === 'sw' || d.kind === 'gun') return false;
  return p.tags['wreck'] !== true;
}

/**
 * Score of moving the stack `units` from `from` into location `to` (`from` null: not on the map).
 * Higher is better. Components: progress toward unheld objectives, cover of the destination, exposure to
 * enemy units nearby and sticking with friendly units.
 */
function scoreStep(env: QueryEnv, side: SideId, units: PieceId[], from: HexId | null, to: string, p: HeuristicParams, objectives: Objective[]): number {
  const { map, terrain } = statics(env);
  const toHex = isGroundLoc(to) ? to : hexOfLoc(to);
  const onMap = map.hex(toHex) !== undefined;

  let progress = 0;
  if (from !== null) {
    const before = gradient(env, objectives, from);
    if (before !== null) {
      // Leaving the map (from a map hex to an off-board one) is only legal where the scenario's exit rules allow it:
      // that is the objective reached. A step between two off-board hexes (units entering along an off-board entry
      // row) is not an exit: it is measured like any other step.
      const leaving = !onMap && map.hex(from) !== undefined;
      const after = leaving ? -1 : gradient(env, objectives, toHex);
      if (after !== null) progress = before - after;
    }
    // No gradient (every objective held, or none known): do not walk off a held objective hex, which keeps a
    // holding stack in place instead of letting equal scores shuffle it around.
    if (onHeld(objectives, from) && !onHeld(objectives, toHex)) progress -= 1;
  }
  let score = p.wObjective * progress;
  if (!onMap) return score;

  score += p.wCover * (terrain[map.hex(toHex)!.terrain]?.tem ?? 0);

  let exposed = 0;
  for (const piece of Object.values(env.state.pieces)) {
    if (!isEnemyUnit(env, piece, side)) continue;
    const h = hexOf(env.state, piece);
    if (h !== null && hexDistance(env, h, toHex) <= EXPOSURE_RANGE) exposed++;
  }
  score -= p.wExposure * exposed;

  const moving = new Set(units);
  if (unitsInHex(env, toHex, side).some((u) => !moving.has(u.id))) score += p.wCohesion;
  return score;
}

/**
 * Score of a movement action for `side`, or null when `action` is not one (`move.start`, `move.step`,
 * `advance`, `move.end`). `move.end` scores `p.endBelow`, so it wins when no step scores higher. A
 * `move.start` scores above `endBelow` when its stack has an unheld objective left to approach and below it
 * otherwise (nothing to gain: the stack stays put). Pass `objectives` (from `objectivesFor`) to reuse them
 * across the actions of one decision; otherwise they are computed here.
 */
export function scoreMoveAction(env: QueryEnv, side: SideId, action: Action, p: HeuristicParams, objectives?: Objective[]): number | null {
  switch (action.type) {
    case 'move.end':
      return p.endBelow;
    case 'move.start': {
      const units = action.units as PieceId[];
      const first = units[0] === undefined ? undefined : env.state.pieces[units[0]];
      const from = first ? hexOf(env.state, first) : null;
      const d = from === null ? null : gradient(env, objectives ?? objectivesFor(env, side), from);
      return d !== null && d > 0 ? p.endBelow + p.wObjective * START_SHARE : p.endBelow - 1e-6;
    }
    case 'move.step': {
      const ms = env.state.ext[MOVE_KEY] as MoveState | undefined;
      if (!ms) return null;
      return scoreStep(env, side, ms.units, ms.hex ?? ms.off ?? null, action.to as string, p, objectives ?? objectivesFor(env, side));
    }
    case 'advance': {
      const units = action.units as PieceId[];
      const first = units[0] === undefined ? undefined : env.state.pieces[units[0]];
      const from = first ? hexOf(env.state, first) : null;
      return scoreStep(env, side, units, from, action.to as string, p, objectives ?? objectivesFor(env, side));
    }
    default:
      return null;
  }
}
