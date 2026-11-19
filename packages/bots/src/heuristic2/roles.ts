/**
 * Own stacks and their roles for one Player Turn of Heuristic 2: MANEUVER stacks walk to the goal, SUPPORT stacks
 * fire at the blockers (they are the only ones, with HOLD, that may fire in the Prep Fire Phase), HOLD stacks stay on
 * a goal already held, RESERVE stacks follow the nearest MANEUVER stack.
 */
import type { HexId, Piece, PieceId, QueryEnv, SideId } from '@asl/engine';
import { isBroken, locKey, statics } from '@asl/rules';
import type { Heuristic2Params } from './params';
import { mfPerTurn } from './path';
import type { PathResult } from './path';
import type { TurnBudget } from './turns';
import type { GoalVerb } from './vc';

export type Role = 'maneuver' | 'support' | 'hold' | 'reserve';

export interface StackInfo {
  /** Sorted unit ids joined by ','. */
  key: string;
  /** Sorted by id. */
  units: PieceId[];
  /** The map hex, or the off-board hex the stack enters from. */
  hex: HexId;
  offboard: boolean;
  /** The vehicle when the stack is one (a vehicle is always its own stack). */
  vehicle: PieceId | null;
  /** MF (MP for a vehicle) per turn: `mfPerTurn`. */
  mf: number;
  /** Printed FP of the units plus the FP of the SW they hold (a vehicle: its machine guns). */
  fp: number;
  /** Every unit of the stack is broken. */
  broken: boolean;
}

const UNIT_KINDS: ReadonlySet<string> = new Set(['squad', 'hs', 'crew', 'leader']);

/** The hex of the stack `pc` belongs to (map hex or off-board entry hex), or null when it is in no stack (not a unit, a wreck, held, eliminated, off board without an entry hex). */
export function stackHexOf(env: QueryEnv, pc: Piece): HexId | null {
  const d = statics(env).counters[pc.defId];
  if (!d) return null;
  if (d.kind === 'vehicle' ? pc.tags['wreck'] === true : !UNIT_KINDS.has(d.kind)) return null;
  if (pc.loc.kind === 'hex') return pc.loc.hex;
  if (pc.loc.kind === 'offboard' && pc.loc.hex) return pc.loc.hex;
  return null;
}

/**
 * The stacks of `side` on the view of `env`, sorted by key: infantry grouped by Location (on the map) or by off-board
 * entry hex, every non-wrecked vehicle on its own. Pieces off board without an entry hex and eliminated ones are left out.
 */
export function ownStacks(env: QueryEnv, side: SideId): StackInfo[] {
  const counters = statics(env).counters;
  const pieces = env.state.pieces;
  const ids = Object.keys(pieces).sort();
  /** FP of the SW (not Guns) held by each unit. */
  const swFp = new Map<PieceId, number>();
  for (const id of ids) {
    const pc = pieces[id]!;
    if (pc.side !== side || pc.loc.kind !== 'held') continue;
    const d = counters[pc.defId];
    if (d?.kind === 'sw') swFp.set(pc.loc.by, (swFp.get(pc.loc.by) ?? 0) + d.fp);
  }
  const groups = new Map<string, { hex: HexId; offboard: boolean; vehicle: PieceId | null; units: PieceId[]; fp: number }>();
  for (const id of ids) {
    const pc = pieces[id]!;
    if (pc.side !== side) continue;
    const hex = stackHexOf(env, pc);
    if (hex === null) continue;
    const d = counters[pc.defId]!;
    const vehicle = d.kind === 'vehicle';
    const offboard = pc.loc.kind !== 'hex';
    const loc = pc.loc.kind === 'hex' ? `h:${locKey(pc.loc)}` : `o:${hex}`;
    const fp = ('fp' in d && typeof d.fp === 'number' && !vehicle ? d.fp : 0) + (swFp.get(id) ?? 0);
    const gk = vehicle ? `v:${id}` : loc;
    let g = groups.get(gk);
    if (!g) {
      g = { hex, offboard, vehicle: vehicle ? id : null, units: [], fp: 0 };
      groups.set(gk, g);
    }
    g.units.push(id);
    g.fp += fp;
  }
  const out: StackInfo[] = [];
  for (const g of groups.values()) {
    const units = [...g.units].sort();
    out.push({
      key: units.join(','),
      units,
      hex: g.hex,
      offboard: g.offboard,
      vehicle: g.vehicle,
      mf: mfPerTurn(env, units),
      fp: g.fp,
      broken: units.every((u) => isBroken(pieces[u]!)),
    });
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export interface Assignment {
  stack: StackInfo;
  role: Role;
  /** The leaf the stack works for (MANEUVER: its path's leaf; RESERVE: that of the MANEUVER stack it follows). */
  goalId: string | null;
  /** MANEUVER: the end of its path; HOLD: its own hex; RESERVE: the goal hex of the nearest MANEUVER stack. */
  goalHex: HexId | null;
  /** Only for MANEUVER stacks (always reachable). */
  path: PathResult | null;
}

export interface RoleInput {
  stacks: StackInfo[];
  /** Stack key → its best path to a goal hex of an active leaf. */
  paths: Map<string, PathResult>;
  /** Stack key → leaf id of its path. */
  goalOf: Map<string, string>;
  /** Stacks (bodies) the active goals still need. */
  demand: number;
  verb: GoalVerb;
  /** Stacks already on a goal hex the side holds. */
  heldGoalStacks: Set<string>;
  /** Stack key → the blocker hexes it can fire at (clear LOS, in reach). */
  blockerLos: Map<string, HexId[]>;
  budget: TurnBudget;
  /**
   * Distance between two hexes (off-board hexes included), used to find the nearest MANEUVER stack of a RESERVE stack.
   * Optional: without it every MANEUVER stack is equally near (the first by key is followed).
   */
  dist?: (a: HexId, b: HexId) => number;
}

/** `turnsNeeded` of a reachable, finite path; undefined otherwise (never MANEUVER). */
function turnsOf(path: PathResult | undefined): number | undefined {
  return path && path.reachable && Number.isFinite(path.turnsNeeded) ? path.turnsNeeded : undefined;
}

const byKey = (a: StackInfo, b: StackInfo): number => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/**
 * Roles of the stacks, in the order of `input.stacks`:
 *  1. broken → RESERVE; in `heldGoalStacks` → HOLD;
 *  2. MANEUVER: stacks with a reachable path, by `turnsNeeded`, then (verb `exit`) vehicles first, then most MF, then
 *     key, until `ceil(demand × pManeuverSurplus)` are MANEUVER; with verb `afv` vehicles are never MANEUVER;
 *  3. all in (`ownMphLeft ≤ pAllInTurns`): every other stack with `turnsNeeded ≤ 1` is MANEUVER (with verb `afv` still
 *     no vehicle);
 *  4. SUPPORT: the other stacks that see a blocker (with verb `afv` a vehicle only one within `pAfvSupportRange`); when blockers are seen and SUPPORT has less than `pMinSupportShare`
 *     of the FP (of the unbroken stacks), MANEUVER stacks that see a blocker become SUPPORT, highest `fp / mf` first,
 *     while MANEUVER keeps at least `demand` stacks (never all in);
 *  5. everything else RESERVE, following the goal hex of the nearest MANEUVER stack.
 */
export function assignRoles(input: RoleInput, p: Heuristic2Params): Assignment[] {
  const { stacks, paths, goalOf, demand, verb, heldGoalStacks, blockerLos, budget } = input;
  const role = new Map<string, Role>();
  const allowed = (s: StackInfo): boolean => !(verb === 'afv' && s.vehicle !== null);

  // 1. broken / hold
  for (const s of stacks) {
    if (s.broken) role.set(s.key, 'reserve');
    else if (heldGoalStacks.has(s.key)) role.set(s.key, 'hold');
  }

  // 2. maneuver
  const want = Math.ceil(demand * p.pManeuverSurplus);
  const candidates = stacks
    .filter((s) => !role.has(s.key) && allowed(s) && turnsOf(paths.get(s.key)) !== undefined)
    .sort((a, b) => {
      const t = turnsOf(paths.get(a.key))! - turnsOf(paths.get(b.key))!;
      if (t !== 0) return t;
      if (verb === 'exit' && (a.vehicle === null) !== (b.vehicle === null)) return a.vehicle !== null ? -1 : 1;
      if (a.mf !== b.mf) return b.mf - a.mf;
      return byKey(a, b);
    });
  let maneuvers = 0;
  for (const s of candidates) {
    if (maneuvers >= want) break;
    role.set(s.key, 'maneuver');
    maneuvers++;
  }

  // 3. all in
  const allIn = budget.ownMphLeft <= p.pAllInTurns;
  if (allIn) {
    for (const s of stacks) {
      const t = turnsOf(paths.get(s.key));
      if (!role.has(s.key) && allowed(s) && t !== undefined && t <= 1) {
        role.set(s.key, 'maneuver');
        maneuvers++;
      }
    }
  }

  // 4. support
  // With verb `afv` a vehicle supports only when a blocker it sees is near enough for its main armament to be worth firing
  // from where it stands; otherwise it stays free to move (it cannot move after Prep Fire).
  const sees = (s: StackInfo): boolean => {
    const seen = blockerLos.get(s.key) ?? [];
    if (verb !== 'afv' || s.vehicle === null || !input.dist) return seen.length > 0;
    return seen.some((h) => input.dist!(s.hex, h) <= p.pAfvSupportRange);
  };
  let supportFp = 0;
  for (const s of stacks) {
    if (!role.has(s.key) && sees(s)) {
      role.set(s.key, 'support');
      supportFp += s.fp;
    }
  }
  const blockersSeen = stacks.some(sees);
  if (blockersSeen && !allIn) {
    const totalFp = stacks.filter((s) => !s.broken).reduce((sum, s) => sum + s.fp, 0);
    const ratio = (s: StackInfo): number => (s.mf > 0 ? s.fp / s.mf : Infinity);
    const convert = stacks.filter((s) => role.get(s.key) === 'maneuver' && sees(s)).sort((a, b) => ratio(b) - ratio(a) || byKey(a, b));
    for (const s of convert) {
      if (supportFp >= p.pMinSupportShare * totalFp) break;
      if (maneuvers - 1 < demand) break;
      role.set(s.key, 'support');
      supportFp += s.fp;
      maneuvers--;
    }
  }

  // 5. reserve
  const movers = stacks.filter((s) => role.get(s.key) === 'maneuver');
  const dist = input.dist ?? ((a: HexId, b: HexId) => (a === b ? 0 : 1));
  return stacks.map((s): Assignment => {
    const r = role.get(s.key) ?? 'reserve';
    switch (r) {
      case 'maneuver': {
        const path = paths.get(s.key)!;
        return { stack: s, role: r, goalId: goalOf.get(s.key) ?? null, goalHex: path.goal, path };
      }
      case 'hold':
        return { stack: s, role: r, goalId: goalOf.get(s.key) ?? null, goalHex: s.hex, path: null };
      case 'support':
        return { stack: s, role: r, goalId: null, goalHex: null, path: null };
      default: {
        let near: StackInfo | undefined;
        let nearD = Infinity;
        for (const m of movers) {
          const d = dist(s.hex, m.hex);
          if (near === undefined || d < nearD) {
            near = m;
            nearD = d;
          }
        }
        const path = near ? paths.get(near.key) : undefined;
        return { stack: s, role: 'reserve', goalId: near ? (goalOf.get(near.key) ?? null) : null, goalHex: path?.goal ?? null, path: null };
      }
    }
  });
}
