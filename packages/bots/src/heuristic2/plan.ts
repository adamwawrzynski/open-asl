/**
 * Turn plan of Heuristic 2, built once per Player Turn (`${turn}|${attacker}`) at the side's first decision of it:
 * the goal tree and the active branch, the turn budget, ONE threat map shared by every path, the role of every own
 * stack, the goal hexes and the blockers (the enemy stacks the SUPPORT stacks fire at).
 */
import { cubeDistance } from '@asl/engine';
import type { HexId, PieceId, QueryEnv, SideId } from '@asl/engine';
import { observeCondition, otherSide, statics } from '@asl/rules';
import type { VictoryCondition, VictoryTarget } from '@asl/rules';
import type { H2Context } from './context';
import { defendAssignments } from './defend';
import type { Posture } from './defend';
import type { Heuristic2Params } from './params';
import { findPath } from './path';
import type { PathResult } from './path';
import { assignRoles, ownStacks, stackHexOf } from './roles';
import type { Assignment, StackInfo } from './roles';
import { buildThreatMap, enemyStacks } from './threat';
import type { EnemyStack, ThreatMap } from './threat';
import { turnBudget, vetoPenalty } from './turns';
import type { TurnBudget } from './turns';
import { buildGoalTree, selectActive } from './vc';
import type { Goal, GoalTree, GoalVerb } from './vc';

export interface TurnPlan {
  /** `${turn}|${attacker}` of the view the plan was built on. */
  key: string;
  budget: TurnBudget;
  tree: GoalTree;
  /** The goal tree of the other side. */
  opponent: GoalTree;
  active: { chosen: string[]; leaves: Goal[] };
  /** The one threat map of the plan, shared by every path. */
  threat: ThreatMap;
  assignments: Assignment[];
  byUnit: Map<PieceId, Assignment>;
  /** Sorted union of the goal hexes of the active leaves (defender: of its posture). */
  goalHexes: HexId[];
  /** Sorted hexes of the enemy stacks that fire at a MANEUVER path or hold a goal hex. */
  blockers: HexId[];
  /** Soft-veto penalty (`vetoPenalty`). */
  penalty: number;
  /** The defender's posture; null for an offensive side. */
  posture: Posture | null;
}

/** Range within which a hex counts as a `losFp` firing position (`fixLosFp` 0; with 1 it is the stack's own normal range). */
const LOS_FP_RANGE = 6;

/**
 * Verbs whose goal hexes depend only on the map and the scenario (not on who holds what or where the enemy is): they are
 * worked out once per plan, even across the refreshes after each move (`losFp` scans the map with LOS traces).
 */
const STATIC_GOAL_VERBS: ReadonlySet<GoalVerb> = new Set(['losFp', 'exit', 'presence']);

const sortedUnique = (hs: Iterable<HexId>): HexId[] => [...new Set(hs)].sort();

/** Distance between two hexes, off-board hexes included; Infinity if either is unknown. */
export function hexDistance(env: QueryEnv, a: HexId, b: HexId): number {
  const { map } = statics(env);
  const ha = map.hex(a) ?? map.offboardHex(a);
  const hb = map.hex(b) ?? map.offboardHex(b);
  if (!ha || !hb) return Infinity;
  return cubeDistance(ha.cube, hb.cube);
}

/** The smallest distance from `hex` to any of `from` (Infinity when `from` is empty). */
function nearest(env: QueryEnv, hex: HexId, from: HexId[]): number {
  let d = Infinity;
  for (const f of from) d = Math.min(d, hexDistance(env, f, hex));
  return d;
}

function losClear(env: QueryEnv, from: HexId, to: HexId): boolean {
  if (from === to) return true;
  return env.query('los.trace', { from, to }, { clear: true, hindrance: 0, parts: [] }).clear;
}

/** The victory condition of an observation id (`0`, `0.1`, ...). */
function vcById(env: QueryEnv, id: string): VictoryCondition | undefined {
  const path = id.split('.').map(Number);
  let vc: VictoryCondition | undefined = statics(env).scenario.victory[path[0]!];
  for (const i of path.slice(1)) vc = vc && (vc.kind === 'all' || vc.kind === 'any') ? vc.of[i] : undefined;
  return vc;
}

/** Map hexes within `range` of the area, outside it, with a clear LOS to at least one area hex. */
function losFpHexes(env: QueryEnv, area: HexId[], range: number): HexId[] {
  const map = statics(env).map;
  const inArea = new Set(area);
  const areaHexes = area.filter((h) => !!map.hex(h));
  const out: HexId[] = [];
  for (const h of map.hexes()) {
    if (inArea.has(h.id)) continue;
    const near = areaHexes.filter((a) => map.distance(h.id, a) <= range);
    if (near.some((a) => losClear(env, h.id, a))) out.push(h.id);
  }
  return out.sort();
}

/** The hexes of the one building of a `together` goal: the most groups already there, then the nearest to own stacks, then id. */
function togetherHexes(env: QueryEnv, side: SideId, leaf: Goal): HexId[] {
  let targets: VictoryTarget[] = leaf.targets;
  const vc = vcById(env, leaf.id);
  if (vc) {
    try {
      targets = observeCondition(env, vc, leaf.id).targets;
    } catch {
      // keep the goal's own (single) building
    }
  }
  const own = ownStacks(env, side).map((s) => s.hex);
  const distOf = (t: VictoryTarget): number => Math.min(Infinity, ...t.hexes.map((h) => nearest(env, h, own)));
  const best = [...targets].sort((a, b) => b.value - a.value || distOf(a) - distOf(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
  return best ? best.hexes : [];
}

/** Hexes of the visible enemy units and "?" stand-ins on the map. */
function enemyHexes(env: QueryEnv, side: SideId, p: Heuristic2Params, enemies?: readonly EnemyStack[]): HexId[] {
  return (enemies ?? enemyStacks(env, side, p)).map((s) => s.hex);
}

/**
 * The hexes the plan walks to (or, for `losFp`, fires from) for one leaf, sorted, map hexes only:
 *  - `control`: every hex of every target not held by `side`; for `controlHexes` only the `required − current +
 *    pSpareTargets` of them nearest to the own stacks (ties by hex id);
 *  - `exit`: the exit hexes; `clear`: the holder hexes; `presence`: the area; `guns`: the gun hexes;
 *  - `losFp`: hexes within 6 of the area, outside it, with a clear LOS to an area hex; with `fixLosFp` 1 and a `range` given, the 6
 *    is `range`, the normal range of the stack asked for (without a `range` it stays 6: the defender reads the attacker's
 *    goal hexes through this function and is not changed by the flag; the planner passes its own range, see `losFpRangeOf`);
 *  - `vpTally`: its controlled-hex targets not held by `side` (all of them once every one is held);
 *  - `together`: the hexes of the one building nearest to the own stacks (after the most groups already there);
 *  - `afv`, `killCvp`, `fallback`: the hexes of the visible enemy units.
 */
export function goalHexesFor(env: QueryEnv, side: SideId, leaf: Goal, p: Heuristic2Params, range?: number): HexId[] {
  const map = statics(env).map;
  const onMap = (hs: Iterable<HexId>): HexId[] => sortedUnique(hs).filter((h) => !!map.hex(h));
  const allHexes = (ts: VictoryTarget[]): HexId[] => onMap(ts.flatMap((t) => t.hexes));
  switch (leaf.verb) {
    case 'control': {
      const unheld = allHexes(leaf.targets.filter((t) => t.owner !== side));
      if (leaf.vcKind !== 'controlHexes' || leaf.required === null) return unheld;
      const n = Math.max(0, leaf.required - leaf.current) + p.pSpareTargets;
      const own = ownStacks(env, side).map((s) => s.hex);
      const ranked = unheld.map((h) => ({ h, d: nearest(env, h, own) })).sort((a, b) => a.d - b.d || (a.h < b.h ? -1 : a.h > b.h ? 1 : 0));
      return ranked
        .slice(0, n)
        .map((x) => x.h)
        .sort();
    }
    case 'exit':
      return onMap(leaf.exit?.hexes ?? leaf.targets.flatMap((t) => t.hexes));
    case 'clear':
    case 'presence':
    case 'guns':
      return allHexes(leaf.targets);
    case 'losFp':
      return losFpHexes(env, allHexes(leaf.targets), p.fixLosFp === 1 && range !== undefined ? range : LOS_FP_RANGE);
    case 'vpTally': {
      const unheld = allHexes(leaf.targets.filter((t) => t.owner !== side));
      return unheld.length > 0 ? unheld : allHexes(leaf.targets);
    }
    case 'together':
      return onMap(togetherHexes(env, side, leaf));
    case 'afv':
    case 'killCvp':
    case 'fallback':
      return onMap(enemyHexes(env, side, p));
    default:
      return [];
  }
}

/**
 * Stacks (bodies) a leaf still needs:
 *  - `control`: the target hexes not held by the leaf's side (for `controlHexes` at most `required − current`);
 *  - `exit`: the remaining VP (or HS equivalents) / 2, rounded up; `clear`: the holder hexes;
 *  - `presence`: `required − current`; `together`: the number of forces (groups) that must be together;
 *  - every other verb 0.
 */
export function demandFor(env: QueryEnv, leaf: Goal): number {
  const remaining = leaf.required === null ? 0 : Math.max(0, leaf.required - leaf.current);
  switch (leaf.verb) {
    case 'control': {
      const unheld = new Set(leaf.targets.filter((t) => t.owner !== leaf.side).flatMap((t) => t.hexes)).size;
      return leaf.vcKind === 'controlHexes' && leaf.required !== null ? Math.min(unheld, remaining) : unheld;
    }
    case 'exit':
      return Math.ceil(remaining / 2);
    case 'clear':
      return leaf.targets.length;
    case 'presence':
      return remaining;
    case 'together': {
      const vc = vcById(env, leaf.id);
      return vc?.kind === 'forcesInBuilding' ? vc.groups.length : 0;
    }
    default:
      return 0;
  }
}

/** Longest normal range of a stack's units and SW (a vehicle: `pVehicleRange`). */
export function stackRange(env: QueryEnv, s: StackInfo, p: Heuristic2Params): number {
  if (s.vehicle !== null) return p.pVehicleRange;
  const { counters } = statics(env);
  const units = new Set(s.units);
  let r = 0;
  for (const id of Object.keys(env.state.pieces).sort()) {
    const pc = env.state.pieces[id]!;
    const mine = units.has(id) || (pc.loc.kind === 'held' && units.has(pc.loc.by));
    if (!mine) continue;
    const d = counters[pc.defId];
    if (d && (d.kind === 'squad' || d.kind === 'hs' || d.kind === 'crew' || d.kind === 'sw')) r = Math.max(r, d.range);
  }
  return r;
}

/** Longest normal range of the unbroken stacks of `side` (the range of the union of the per-stack `losFp` goal hexes). */
function longestRange(env: QueryEnv, side: SideId, p: Heuristic2Params): number {
  return Math.max(0, ...ownStacks(env, side).filter((s) => !s.broken).map((s) => stackRange(env, s, p)));
}

/**
 * The normal range that selects the `losFp` goal hexes of the plan of `side` under `fixLosFp` 1: that of the stack `s`, or without a
 * stack (the union of the leaf's goal hexes) the longest normal range of the side's unbroken stacks. Undefined when the goal
 * hexes do not depend on it (`fixLosFp` 0, another verb): then the leaf has one set of goal hexes for everybody.
 */
export function losFpRangeOf(env: QueryEnv, side: SideId, leaf: Goal, s: StackInfo | undefined, p: Heuristic2Params): number | undefined {
  if (p.fixLosFp !== 1 || leaf.verb !== 'losFp') return undefined;
  return s !== undefined ? stackRange(env, s, p) : longestRange(env, side, p);
}

/** `staticGoalHexes` key of a leaf's goal hexes in the plan `planKey`; one per normal range for a `losFp` leaf under `fixLosFp` 1 (the union has the key of the longest range). */
export function goalHexKey(planKey: string, leaf: Goal, range: number | undefined): string {
  return range === undefined ? `${planKey}|${leaf.id}` : `${planKey}|${leaf.id}|r${range}`;
}

/**
 * `fixLosFp` 1: stacks (bodies) a `losFp` leaf needs, i.e. the stacks that bring the missing firepower (required − counted) to
 * bear: the missing amount over the mean firepower of the unbroken stacks that have any, rounded up (never fewer than the stacks
 * whose firepower, strongest first, covers it), at most all those stacks and at least `pMinDemand`; 0 when nothing is missing or
 * the requirement is hidden. A stack's firepower is the bot's estimate, its units' printed FP plus its SW's (`StackInfo.fp`): the
 * rules count one best attack per unit (a squad its own FP and one SW, or two SW), so the covering-count guarantee holds for
 * this estimate, not for the rules' FP.
 */
export function losFpDemand(stacks: readonly StackInfo[], leaf: Goal, p: Heuristic2Params): number {
  const missing = leaf.required === null ? 0 : leaf.required - leaf.current;
  if (missing <= 0) return 0;
  const fps = stacks.filter((s) => !s.broken && s.fp > 0).map((s) => s.fp);
  if (fps.length === 0) return p.pMinDemand;
  const mean = fps.reduce((a, b) => a + b, 0) / fps.length;
  return Math.max(p.pMinDemand, Math.min(fps.length, Math.ceil(missing / mean)));
}

/** Sorted hexes of the enemy stacks that fire at a hex of a MANEUVER path or hold one of `goalHexes`. */
function blockersOf(env: QueryEnv, side: SideId, p: Heuristic2Params, enemies: readonly EnemyStack[], threat: ThreatMap, assignments: Assignment[], goalHexes: HexId[]): HexId[] {
  const enemy = new Set(enemyHexes(env, side, p, enemies));
  const goals = new Set(goalHexes);
  const out = new Set<HexId>();
  for (const h of enemy) if (goals.has(h)) out.add(h);
  for (const a of assignments) {
    if (a.role !== 'maneuver' || !a.path) continue;
    for (const h of a.path.hexes) for (const s of threat.sources(h)) if (enemy.has(s)) out.add(s);
  }
  return [...out].sort();
}

function byUnitOf(assignments: Assignment[]): Map<PieceId, Assignment> {
  const m = new Map<PieceId, Assignment>();
  for (const a of assignments) for (const u of a.stack.units) m.set(u, a);
  return m;
}

/** The other side of the scenario (none in a one-sided test position). */
function opponentOf(env: QueryEnv, side: SideId): SideId | undefined {
  try {
    return otherSide(env.state, side);
  } catch {
    return undefined;
  }
}

/**
 * Builds the plan of `ctx.side` on the view. Offensive side (it has victory conditions): the active branch from
 * `selectActive` (hysteresis against `ctx.mem.prevChosen`) with a leaf's cost = the cheapest `findPath` cost of any
 * unbroken own stack to its goal hexes (Infinity without goal hexes, so an OR takes another branch); each stack's path
 * is its cheapest one to a leaf that needs bodies (any active leaf when none does); roles from `assignRoles`, whose
 * `blockerLos` comes from a first pass without support (the MANEUVER set before step 4 does not depend on it).
 * Non-offensive side: `defendAssignments`.
 */
export function buildTurnPlan(ctx: H2Context): TurnPlan {
  const { env, side, p, view } = ctx;
  const key = `${view.turn}|${view.attacker}`;
  const budget = turnBudget(env, side, p);
  const tree = buildGoalTree(env, side);
  const opp = opponentOf(env, side);
  const opponent: GoalTree = opp !== undefined ? buildGoalTree(env, opp) : { side: '', offensive: false, roots: [], vetoes: [] };
  // One enemyStacks and one ThreatMap per build, shared by every path.
  const enemies = enemyStacks(env, side, p);
  const threat = buildThreatMap(env, side, p, enemies);
  const penalty = vetoPenalty(tree, p);
  const stacks = ownStacks(env, side);

  if (!tree.offensive) {
    const d = defendAssignments(env, side, stacks, opponent, threat, budget, p);
    return {
      key,
      budget,
      tree,
      opponent,
      active: { chosen: [], leaves: [] },
      threat,
      assignments: d.assignments,
      byUnit: byUnitOf(d.assignments),
      goalHexes: sortedUnique(d.goalHexes),
      blockers: [],
      // The `clear` posture preserves units: a higher penalty lowers the stop threshold.
      penalty: penalty + d.extraPenalty,
      posture: d.posture,
    };
  }

  // The goal hexes of a leaf (of a `losFp` leaf under `fixLosFp` those of one stack's normal range, when a stack is given).
  const hexMemo = new Map<string, HexId[]>();
  const hexesOf = (leaf: Goal, s?: StackInfo): HexId[] => {
    const range = losFpRangeOf(env, side, leaf, s, p);
    const k = goalHexKey(key, leaf, range);
    let hs = hexMemo.get(k) ?? ctx.mem.staticGoalHexes.get(k);
    if (!hs) {
      hs = goalHexesFor(env, side, leaf, p, range);
      if (STATIC_GOAL_VERBS.has(leaf.verb)) ctx.mem.staticGoalHexes.set(k, hs);
    }
    hexMemo.set(k, hs);
    return hs;
  };
  const pathMemo = new Map<string, PathResult>();
  const pathOf = (s: StackInfo, leaf: Goal): PathResult => {
    const k = `${s.key}|${leaf.id}`;
    let r = pathMemo.get(k);
    if (!r) {
      r = findPath(env, side, { units: s.units, from: s.hex, goals: hexesOf(leaf, s), threat, enemies }, p);
      pathMemo.set(k, r);
    }
    return r;
  };
  const able = stacks.filter((s) => !s.broken);
  const costMemo = new Map<string, number>();
  const cost = (g: Goal): number => {
    const memo = costMemo.get(g.id);
    if (memo !== undefined) return memo;
    let c: number;
    if (g.achieved || g.verb === 'veto') c = 0;
    else if (g.verb === 'all') c = Math.max(0, ...g.children.filter((x) => x.verb !== 'veto').map(cost));
    else if (g.verb === 'any') c = Math.min(Infinity, ...g.children.map(cost));
    else c = hexesOf(g).length === 0 ? Infinity : Math.min(Infinity, ...able.map((s) => pathOf(s, g).cost));
    costMemo.set(g.id, c);
    return c;
  };
  const active = selectActive(tree, cost, ctx.mem.prevChosen, p.pSwitchMargin);

  // `fixLosFp`: a `losFp` leaf with goal hexes demands the stacks that bring its missing firepower to bear.
  const demands = active.leaves.map((l) => (p.fixLosFp === 1 && l.verb === 'losFp' ? (hexesOf(l).length > 0 ? losFpDemand(able, l, p) : 0) : demandFor(env, l)));
  const needy = active.leaves.filter((_, i) => demands[i]! > 0);
  const pool = needy.length > 0 ? needy : active.leaves;
  // Rule: if every active leaf has demand 0 but some leaf has goal hexes, demand = pMinDemand. Such a branch (`afv`,
  // `killCvp`, `losFp`, `fallback`) would otherwise leave every stack SUPPORT or RESERVE, and the SUPPORT stacks would
  // prep fire away their movement (root cause B), e.g. demo-armor's infantry.
  const rawDemand = demands.reduce((a, b) => a + b, 0);
  const demand = rawDemand > 0 ? rawDemand : active.leaves.some((l) => hexesOf(l).length > 0) ? p.pMinDemand : 0;
  let verb: GoalVerb = active.leaves[0]?.verb ?? 'fallback';
  let most = 0;
  active.leaves.forEach((l, i) => {
    if (demands[i]! > most) {
      most = demands[i]!;
      verb = l.verb;
    }
  });

  const paths = new Map<string, PathResult>();
  const goalOf = new Map<string, string>();
  for (const s of able) {
    let best: { path: PathResult; leaf: Goal } | undefined;
    for (const leaf of pool) {
      if (hexesOf(leaf).length === 0) continue;
      const r = pathOf(s, leaf);
      if (best === undefined || r.cost < best.path.cost) best = { path: r, leaf };
    }
    if (!best) continue;
    paths.set(s.key, best.path);
    if (best.path.reachable) goalOf.set(s.key, best.leaf.id);
  }

  // Stacks already on a goal hex the side holds (control / vpTally), in the area (presence) or in the building (together).
  // Control stays with the side after its units leave (the rules keep it until the enemy takes it back), so a holder of a Controlled hex (control only) is
  // released to MANEUVER while the stacks on no held hex cannot meet the demand: it sweeps on to the next hex
  // (sk-s7: 15 hexes with four stacks). An area (presence) or building (together) must be occupied: always HOLD.
  const held = new Set<HexId>();
  const controlled = new Set<HexId>();
  for (const leaf of active.leaves) {
    if (leaf.verb === 'control') {
      for (const t of leaf.targets) if (t.owner === side) for (const h of t.hexes) controlled.add(h);
    } else if (leaf.verb === 'vpTally') {
      for (const t of leaf.targets) if (t.owner === side) for (const h of t.hexes) held.add(h);
    } else if (leaf.verb === 'presence' || leaf.verb === 'together') {
      for (const h of hexesOf(leaf)) held.add(h);
    }
  }
  const onMapAble = able.filter((s) => !s.offboard);
  const free = onMapAble.filter((s) => !held.has(s.hex) && !controlled.has(s.hex)).length + (able.length - onMapAble.length);
  const holdControlled = free >= demand;
  const heldGoalStacks = new Set(onMapAble.filter((s) => held.has(s.hex) || (holdControlled && controlled.has(s.hex))).map((s) => s.key));
  const goalHexes = sortedUnique(active.leaves.flatMap((l) => hexesOf(l)));
  const dist = (a: HexId, b: HexId): number => hexDistance(env, a, b);
  const base = { stacks, paths, goalOf, demand, verb, heldGoalStacks, budget, dist };

  // First pass without blockers: the MANEUVER paths whose threat sources are the blockers.
  const first = assignRoles({ ...base, blockerLos: new Map() }, p);
  const pre = blockersOf(env, side, p, enemies, threat, first, goalHexes);
  const blockerLos = new Map<string, HexId[]>();
  if (pre.length > 0) {
    const map = statics(env).map;
    for (const s of able) {
      if (s.offboard || s.fp <= 0 || !map.hex(s.hex)) continue;
      const reach = p.pBlockerRangeFactor * stackRange(env, s, p);
      const seen = pre.filter((b) => map.distance(s.hex, b) <= reach && losClear(env, s.hex, b));
      if (seen.length > 0) blockerLos.set(s.key, seen);
    }
  }
  const assignments = assignRoles({ ...base, blockerLos }, p);
  return {
    key,
    budget,
    tree,
    opponent,
    active,
    threat,
    assignments,
    byUnit: byUnitOf(assignments),
    goalHexes,
    blockers: blockersOf(env, side, p, enemies, threat, assignments, goalHexes),
    penalty,
    posture: null,
  };
}

/** Where the own units are: changes when a move has been made (or a unit was lost). */
function positionsSig(ctx: H2Context): string {
  const out: string[] = [];
  for (const id of Object.keys(ctx.view.pieces).sort()) {
    const pc = ctx.view.pieces[id]!;
    if (pc.side !== ctx.side || pc.loc.kind === 'held') continue;
    out.push(`${id}@${JSON.stringify(pc.loc)}`);
  }
  return out.join(';');
}

/** A move is under way: the decision offers more than starting one. */
function moving(ctx: H2Context): boolean {
  return ctx.legal.some((a) => (a.type.startsWith('move.') && a.type !== 'move.start') || (a.type.startsWith('vmove.') && a.type !== 'vmove.start'));
}

/** Every unit of the stack is still where the plan found it and has not moved this phase. */
function unmoved(ctx: H2Context, s: StackInfo): boolean {
  return s.units.every((u) => {
    const pc = ctx.view.pieces[u];
    if (!pc || pc.tags['moved'] === true) return false;
    if (pc.loc.kind === 'hex') return !s.offboard && pc.loc.hex === s.hex;
    return pc.loc.kind === 'offboard' && s.offboard && pc.loc.hex === s.hex;
  });
}

/**
 * The plan after a completed move: a new threat map (the view changed), and new paths for the MANEUVER stacks that
 * have not moved; one left without a path becomes RESERVE (following the nearest MANEUVER stack's goal hex).
 */
function refreshPaths(ctx: H2Context, plan: TurnPlan): TurnPlan {
  const { env, side, p } = ctx;
  const enemies = enemyStacks(env, side, p);
  const threat = buildThreatMap(env, side, p, enemies);
  const leaves = new Map(plan.active.leaves.map((l) => [l.id, l]));
  // Goal hexes once per leaf in this refresh; those of a static verb (map geometry only) once per plan.
  const hexMemo = new Map<string, HexId[]>();
  const hexesOf = (leaf: Goal, s?: StackInfo): HexId[] => {
    const range = losFpRangeOf(env, side, leaf, s, p);
    const k = goalHexKey(plan.key, leaf, range);
    let hs = hexMemo.get(k) ?? ctx.mem.staticGoalHexes.get(k);
    if (!hs) {
      hs = goalHexesFor(env, side, leaf, p, range);
      if (STATIC_GOAL_VERBS.has(leaf.verb)) ctx.mem.staticGoalHexes.set(k, hs);
    }
    hexMemo.set(k, hs);
    return hs;
  };
  const assignments = plan.assignments.map((a): Assignment => {
    if (a.role !== 'maneuver' || !unmoved(ctx, a.stack)) return a;
    const leaf = a.goalId !== null ? leaves.get(a.goalId) : undefined;
    const goals = leaf ? hexesOf(leaf, a.stack) : [];
    const path = findPath(env, side, { units: a.stack.units, from: a.stack.hex, goals, threat, enemies }, p);
    if (path.reachable && Number.isFinite(path.turnsNeeded)) return { ...a, goalHex: path.goal, path };
    return { ...a, role: 'reserve', path: null };
  });
  // A demoted stack follows the goal hex of the nearest remaining MANEUVER stack.
  const movers = assignments.filter((a) => a.role === 'maneuver');
  const fixed = assignments.map((a, i): Assignment => {
    if (a.role !== 'reserve' || plan.assignments[i]!.role !== 'maneuver') return a;
    let near: Assignment | undefined;
    for (const m of movers) if (!near || hexDistance(env, a.stack.hex, m.stack.hex) < hexDistance(env, a.stack.hex, near.stack.hex)) near = m;
    return { ...a, goalId: near?.goalId ?? null, goalHex: near?.goalHex ?? null };
  });
  return {
    ...plan,
    threat,
    assignments: fixed,
    byUnit: byUnitOf(fixed),
    blockers: blockersOf(env, side, p, enemies, threat, fixed, plan.goalHexes),
  };
}

/**
 * An own stack has a unit the plan does not know: reinforcements that got their off-board entry hex after the plan was
 * built (lma-2 enters at the start of the MPh), or units that came into play otherwise.
 */
function hasUnknownStack(ctx: H2Context, plan: TurnPlan): boolean {
  for (const pc of Object.values(ctx.view.pieces)) {
    if (pc.side === ctx.side && !plan.byUnit.has(pc.id) && stackHexOf(ctx.env, pc) !== null) return true;
  }
  return false;
}

/**
 * The plan current at this decision, cached in `ctx.mem.plan` by key: rebuilt at the side's first decision of a new
 * `${turn}|${attacker}` (and `ctx.mem.prevChosen` updated for the hysteresis), and rebuilt between moves when an own
 * stack holds a unit the plan does not know (reinforcements placed after the plan was built); in the side's own MPh, once a move has
 * been completed (own units elsewhere, no move under way) only the paths of the MANEUVER stacks that have not moved are
 * recomputed. Every new or refreshed plan goes to `ctx.hooks.onPlan`.
 */
export function currentPlan(ctx: H2Context): TurnPlan {
  const mem = ctx.mem;
  const key = `${ctx.view.turn}|${ctx.view.attacker}`;
  let plan = mem.plan;
  if (!plan || plan.key !== key || (!moving(ctx) && hasUnknownStack(ctx, plan))) {
    if (!plan || plan.key !== key) mem.staticGoalHexes.clear();
    plan = buildTurnPlan(ctx);
    mem.plan = plan;
    if (plan.posture === null) mem.prevChosen = new Set(plan.active.chosen);
    mem.planSig = positionsSig(ctx);
    ctx.hooks.onPlan?.(plan);
    return plan;
  }
  if (plan.posture === null && ctx.view.phase === 'MPh' && ctx.view.attacker === ctx.side && !moving(ctx)) {
    const sig = positionsSig(ctx);
    if (sig !== mem.planSig) {
      plan = refreshPaths(ctx, plan);
      mem.plan = plan;
      mem.planSig = sig;
      ctx.hooks.onPlan?.(plan);
    }
  }
  return plan;
}
