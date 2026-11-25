/**
 * Infantry movement of Heuristic 2: path following with a relative-exposure stop, turn urgency, the advance into the
 * goal (Close Combat) and the exit off the map.
 *
 *  - `move.start`: candidates are the off-board stacks (any role, always: an entering force that never enters is lost),
 *    MANEUVER, RESERVE and HOLD stacks whose goal hex is not their own hex; order off-board, MANEUVER (fewest
 *    `turnsNeeded`), RESERVE, HOLD, then key. An on-map stack is only started when it has a finite path whose first
 *    hex holds no visible enemy and would not stop it at once (rule (b) below), or (MANEUVER) when it stands on an exit
 *    goal hex: starting it otherwise is a zero-step move. The goal hexes are re-read from the view at each decision
 *    (`goalsOf`: Control changes as stacks move, so a stack sweeps on through the hexes it takes).
 *  - `move.step`: an exit into a goal (an off-map step from an exit goal hex, else `move.exit`) always wins. Otherwise the path is
 *    re-planned from the current hex, visited hexes are skipped and the legal step on the path is taken (among steps
 *    with equal path cost to the path hex after next, the higher `wPathCover × TEM`). The move ends only (a) on the goal
 *    hex, (b) when `threat(next) − threat(here) > stopThreshold(budget, ownMphLeft − turnsNeeded, penalty)`, (c) when no
 *    legal step is on a path. An off-board stack never ends off board: it takes its best on-map step.
 *  - `advance`: MANEUVER stacks advance into an adjacent goal hex (enemy-occupied only with `useCcAdvance`), else into
 *    the next hex of their path (off the map from an exit goal hex); an off-board stack that may still enter does so
 *    (it would be eliminated otherwise).
 *  - `cc.declare`: the declaration whose attackers are all MANEUVER units, in a goal hex; otherwise no attacks. With
 *    `fixCcAttack` the goal hex is not required, and when no declaration has only MANEUVER attackers the first declaration
 *    with attacks that the rules list is taken (units of any role).
 */
import type { Action, HexId, PieceId, QueryEnv } from '@asl/engine';
import { hexOfLoc, statics } from '@asl/rules';
import type { MoveState } from '@asl/rules';
import type { H2Context } from './context';
import { findPath, mfPerTurn } from './path';
import type { PathResult } from './path';
import { goalHexKey, goalHexesFor, hexDistance, losFpRangeOf } from './plan';
import type { TurnPlan } from './plan';
import { stackHexOf } from './roles';
import type { Assignment } from './roles';
import { enemyStacks } from './threat';
import { stopThreshold } from './turns';
import type { Goal } from './vc';

const MOVE_KEY = 'sk1.move';
const CC_KEY = 'sk1.cc';
const EPS = 1e-9;

const sortedUnique = (hs: Iterable<HexId>): HexId[] => [...new Set(hs)].sort();

/** The hex of a unit's stack: its map hex or its off-board entry hex; null when neither. */
function unitHex(env: QueryEnv, id: PieceId): HexId | null {
  const pc = env.state.pieces[id];
  if (!pc) return null;
  if (pc.loc.kind === 'hex') return pc.loc.hex;
  if (pc.loc.kind === 'offboard' && pc.loc.hex) return pc.loc.hex;
  return null;
}

function isOffboard(env: QueryEnv, id: PieceId): boolean {
  return env.state.pieces[id]?.loc.kind === 'offboard';
}

function isVehicle(env: QueryEnv, id: PieceId): boolean {
  const pc = env.state.pieces[id];
  return !!pc && statics(env).counters[pc.defId]?.kind === 'vehicle';
}

/** The assignment of the first of `units` the plan knows. */
function assignmentOf(plan: TurnPlan, units: readonly PieceId[]): Assignment | undefined {
  for (const u of units) {
    const a = plan.byUnit.get(u);
    if (a) return a;
  }
  return undefined;
}

/**
 * What one decision knows about the map: the visible enemy stacks and the hexes they and the own units are in (with
 * `fixVehicleInTarget` only the own personnel: a vehicle does not gain Control).
 */
export interface Scene {
  enemies: ReturnType<typeof enemyStacks>;
  enemyAt: Set<HexId>;
  ownAt: Set<HexId>;
}

/** Exported for tests. */
export function sceneOf(ctx: H2Context): Scene {
  const enemies = enemyStacks(ctx.env, ctx.side, ctx.p);
  const ownAt = new Set<HexId>();
  for (const id of Object.keys(ctx.env.state.pieces).sort()) {
    const pc = ctx.env.state.pieces[id]!;
    if (pc.side !== ctx.side || pc.loc.kind !== 'hex' || stackHexOf(ctx.env, pc) === null) continue;
    // [FIX-001] A vehicle never gains building Control, so it does not make a target hex "held".
    if (ctx.p.fixVehicleInTarget === 1 && isVehicle(ctx.env, pc.id)) continue;
    ownAt.add(pc.loc.hex);
  }
  return { enemies, enemyAt: new Set(enemies.map((s) => s.hex)), ownAt };
}

/**
 * The goal hexes of a `control` / `vpTally` leaf worth walking to now: of a target the side does not hold but already
 * has units in, only its hexes with visible enemy units (Control is lost to them, so that is where to go: Close
 * Combat), or its hexes without own units when no enemy is seen; every hex of the other targets.
 */
function usefulControlHexes(ctx: H2Context, leaf: Goal, hexes: HexId[], scene: Scene): HexId[] {
  const map = statics(ctx.env).map;
  const useful = new Set<HexId>();
  for (const t of leaf.targets) {
    if (t.owner === ctx.side) continue;
    const hs = t.hexes.filter((h) => !!map.hex(h));
    if (!hs.some((h) => scene.ownAt.has(h))) {
      hs.forEach((h) => useful.add(h));
      continue;
    }
    const enemyIn = hs.filter((h) => scene.enemyAt.has(h));
    (enemyIn.length > 0 ? enemyIn : hs.filter((h) => !scene.ownAt.has(h))).forEach((h) => useful.add(h));
  }
  return hexes.filter((h) => useful.has(h));
}

/**
 * The hexes a stack walks to now: a MANEUVER stack's leaf goal hexes (re-read from the view: Control changes as it
 * moves; for `control` / `vpTally` only the useful ones, see `usefulControlHexes`); any other stack's goal hex; with
 * neither (an unknown stack, a stack without a goal) the plan's goal hexes. Exported for tests.
 */
export function goalsOf(ctx: H2Context, plan: TurnPlan, a: Assignment | undefined, scene: Scene): HexId[] {
  if (a && a.role === 'maneuver' && a.goalId !== null) {
    const leaf = plan.active.leaves.find((l) => l.id === a.goalId);
    if (leaf) {
      // `fixLosFp`: the goal hexes of the stack's own normal range; an empty set (no hex in range) leaves the stack without goals here, and
      // the callers (the move step and the Advance of an entering stack) then fall back to the union `plan.goalHexes`.
      const range = losFpRangeOf(ctx.env, ctx.side, leaf, a.stack, ctx.p);
      const hs = ctx.mem.staticGoalHexes.get(goalHexKey(plan.key, leaf, range)) ?? goalHexesFor(ctx.env, ctx.side, leaf, ctx.p, range);
      return sortedUnique(leaf.verb === 'control' || leaf.verb === 'vpTally' ? usefulControlHexes(ctx, leaf, hs, scene) : hs);
    }
  }
  if (a && a.goalHex !== null) return [a.goalHex];
  return plan.goalHexes;
}

/** The exit goal hexes of the active leaves (an off-map step from one of them is an exit into a goal). */
function exitGoalHexes(plan: TurnPlan): Set<HexId> {
  const out = new Set<HexId>();
  for (const l of plan.active.leaves) if (l.verb === 'exit') for (const h of l.exit?.hexes ?? []) out.add(h);
  return out;
}

/** Whether `loc` is an off-board hex (an exit, from the map). */
function offMap(env: QueryEnv, loc: unknown): boolean {
  if (typeof loc !== 'string') return false;
  const map = statics(env).map;
  const h = hexOfLoc(loc);
  return !map.hex(h) && !!map.offboardHex(h);
}

/** MF the stack spends entering `to` from `from` (largest over the units, capped at one turn), as in `findPath`. */
function stepMf(env: QueryEnv, units: readonly PieceId[], from: HexId, to: HexId, perTurn: number): number {
  const off = !statics(env).map.hex(from);
  let worst = 0;
  for (const u of units) {
    const c = off
      ? env.query('move.cost', { unit: u, from: null, off: from, to, viaRoad: false }, Infinity)
      : env.query('move.cost', { unit: u, from, to, viaRoad: false }, Infinity);
    if (!Number.isFinite(c)) return Infinity;
    worst = Math.max(worst, c);
  }
  return Math.min(worst, perTurn);
}

/** Rule (b): entering `next` from `here` raises the threat by more than the stop threshold of the path. */
function tooExposed(ctx: H2Context, plan: TurnPlan, here: HexId, next: HexId, path: PathResult): boolean {
  const slack = plan.budget.ownMphLeft - path.turnsNeeded;
  const limit = stopThreshold(plan.budget, slack, plan.penalty, ctx.p);
  return plan.threat.at(next) - plan.threat.at(here) > limit;
}

function pathFrom(ctx: H2Context, plan: TurnPlan, scene: Scene, units: PieceId[], from: HexId, goals: HexId[]): PathResult {
  return findPath(ctx.env, ctx.side, { units, from, goals, threat: plan.threat, enemies: scene.enemies }, ctx.p);
}

/** The first of `items` with the smallest `key` (stable: ties keep the earlier one). */
function argmin<T>(items: readonly T[], key: (x: T) => number): T | undefined {
  let best: T | undefined;
  let bestK = Infinity;
  for (const x of items) {
    const k = key(x);
    if (best === undefined || k < bestK) {
      best = x;
      bestK = k;
    }
  }
  return best;
}

/** Distance from `h` to the nearest of `goals` (Infinity without goals). */
function nearestGoal(env: QueryEnv, h: HexId, goals: readonly HexId[]): number {
  let d = Infinity;
  for (const g of goals) d = Math.min(d, hexDistance(env, h, g));
  return d;
}

// ---------------------------------------------------------------------------------------------------------------------
// move.start

interface StartCandidate {
  action: Action;
  units: PieceId[];
  hex: HexId;
  offboard: boolean;
  /** 0 off-board, 1 MANEUVER, 2 RESERVE, 3 HOLD. */
  rank: number;
  turns: number;
  key: string;
  assignment: Assignment | undefined;
}

const RANK: Partial<Record<string, number>> = { maneuver: 1, reserve: 2, hold: 3 };

function chooseStart(ctx: H2Context, plan: TurnPlan, legal: Action[]): Action | null {
  const { env } = ctx;
  // Per stack (Location or off-board hex), the start with the most units: the whole stack (the rules list single
  // units first). Manhandling a Gun and vehicles are not this handler's.
  const byStack = new Map<string, Action>();
  for (const a of legal) {
    if (a.type !== 'move.start' || a.manhandle !== undefined) continue;
    const units = (a.units as PieceId[] | undefined) ?? [];
    const first = units[0];
    if (first === undefined || units.some((u) => isVehicle(env, u))) continue;
    const pc = env.state.pieces[first]!;
    const k = pc.loc.kind === 'hex' ? `h:${JSON.stringify(pc.loc)}` : `o:${unitHex(env, first)}`;
    const old = byStack.get(k);
    if (!old || units.length > (old.units as PieceId[]).length) byStack.set(k, a);
  }
  const cands: StartCandidate[] = [];
  for (const action of byStack.values()) {
    const units = [...(action.units as PieceId[])].sort();
    const hex = unitHex(env, units[0]!);
    if (hex === null) continue;
    const offboard = isOffboard(env, units[0]!);
    const a = assignmentOf(plan, units);
    const rank = offboard ? 0 : a ? RANK[a.role] : undefined;
    if (rank === undefined) continue;
    if (!offboard && a!.role === 'hold' && (a!.goalHex === null || a!.goalHex === hex)) continue;
    const turns = a?.role === 'maneuver' && a.path ? a.path.turnsNeeded : Infinity;
    cands.push({ action, units, hex, offboard, rank, turns, key: units.join(','), assignment: a });
  }
  cands.sort((x, y) => x.rank - y.rank || (x.rank === 1 ? x.turns - y.turns : 0) || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  if (cands.length === 0) return null;
  const scene = sceneOf(ctx);
  const exits = exitGoalHexes(plan);
  for (const c of cands) {
    if (c.offboard) return c.action;
    // On an exit goal hex: start, the exit comes first.
    if (c.assignment?.role === 'maneuver' && exits.has(c.hex)) return c.action;
    const path = pathFrom(ctx, plan, scene, c.units, c.hex, goalsOf(ctx, plan, c.assignment, scene));
    // Never moved without a finite path, nor started only to stop at once (a zero-step move): on the goal already,
    // the first hex an enemy one (the Advance Phase goes there), or too exposed.
    if (!path.reachable || !Number.isFinite(path.turnsNeeded) || path.hexes.length < 2) continue;
    const next = path.hexes[1]!;
    if (scene.enemyAt.has(next) || tooExposed(ctx, plan, c.hex, next, path)) continue;
    return c.action;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// move.step

/** Resets `ctx.mem.visited` when a new move has started and adds the current hex. */
function trackMove(ctx: H2Context, ms: MoveState): void {
  const s = ctx.env.state;
  const key = `${s.turn}|${s.phase}|${s.attacker}|${(ms.started ?? ms.units).join(',')}`;
  if (key !== ctx.mem.moveKey) {
    ctx.mem.moveKey = key;
    ctx.mem.visited = new Set();
  }
  const here = ms.hex ?? ms.off ?? null;
  if (here !== null) ctx.mem.visited.add(here);
}

/** Map-hex steps of `legal` not into a visited hex, one per hex (the plain variant before the Woods-Road one). */
function mapSteps(ctx: H2Context, legal: Action[]): Map<HexId, Action> {
  const map = statics(ctx.env).map;
  const out = new Map<HexId, Action>();
  for (const a of legal) {
    if (a.type !== 'move.step' || a.bypass !== undefined || a.beneath !== undefined || typeof a.to !== 'string') continue;
    const to = hexOfLoc(a.to);
    if (!map.hex(to) || ctx.mem.visited.has(to)) continue;
    const old = out.get(to);
    if (!old || (old.woods && !a.woods)) out.set(to, a);
  }
  return out;
}

function chooseStep(ctx: H2Context, plan: TurnPlan, legal: Action[], ms: MoveState): Action | null {
  const { env } = ctx;
  const map = statics(env).map;
  const end = legal.find((a) => a.type === 'move.end');
  const offboard = ms.hex === null;
  const here = ms.hex ?? ms.off ?? null;
  trackMove(ctx, ms);
  const a = assignmentOf(plan, ms.started ?? ms.units);

  // An exit into a goal always wins: the whole stack stepping off the map from an exit goal hex, else a unit's
  // `move.exit` (legal only where the scenario lets it exit).
  if (!offboard && here !== null && exitGoalHexes(plan).has(here)) {
    const off = legal.find((x) => x.type === 'move.step' && offMap(env, x.to));
    if (off) return off;
  }
  const exitAct = legal.find((x) => x.type === 'move.exit');
  if (exitAct) return exitAct;

  const scene = sceneOf(ctx);
  const steps = mapSteps(ctx, legal);
  let goals = goalsOf(ctx, plan, a, scene);
  if (offboard && goals.length === 0) goals = plan.goalHexes;
  // (a) On a goal hex.
  if (!offboard && here !== null && goals.includes(here) && end) return end;

  const path = here !== null ? pathFrom(ctx, plan, scene, ms.units, here, goals) : null;
  const next = path && path.reachable && path.hexes.length >= 2 ? path.hexes[1]! : null;
  if (path && here !== null && next !== null && steps.has(next)) {
    let pick = next;
    // Equal path cost to the hex after next through another legal step: prefer the higher TEM (`wPathCover`).
    const after = path.hexes[2];
    if (after !== undefined && ctx.p.wPathCover > 0) {
      const perTurn = mfPerTurn(env, ms.units);
      const via = (h: HexId): number => stepMf(env, ms.units, here, h, perTurn) + ctx.p.wPathExposure * plan.threat.at(h) + stepMf(env, ms.units, h, after, perTurn);
      const tem = (h: HexId): number => ctx.p.wPathCover * env.query('hex.tem', { hex: h }, 0);
      const base = via(next);
      let bestTem = tem(next);
      for (const h of [...steps.keys()].sort()) {
        if (h === next || h === after || scene.enemyAt.has(h) || map.distance(h, after) !== 1) continue;
        if (Math.abs(via(h) - base) > EPS) continue;
        const t = tem(h);
        if (t > bestTem + EPS) {
          bestTem = t;
          pick = h;
        }
      }
    }
    // (b) Too exposed: end the move (never off board).
    if (!offboard && end && tooExposed(ctx, plan, here, pick, path)) return end;
    return steps.get(pick)!;
  }

  // The path's next hex is not a legal step (overstacked, already visited): the cheapest path through a legal step.
  // Not when it is an enemy hex: the stack is next to it and goes in by the Advance Phase.
  if (here !== null && path && next !== null && !scene.enemyAt.has(next)) {
    const perTurn = mfPerTurn(env, ms.units);
    let best: { h: HexId; cost: number; via: PathResult } | undefined;
    for (const h of [...steps.keys()].sort()) {
      if (scene.enemyAt.has(h) && !goals.includes(h)) continue;
      const via = pathFrom(ctx, plan, scene, ms.units, h, goals);
      if (!via.reachable || !Number.isFinite(via.cost)) continue;
      const cost = stepMf(env, ms.units, here, h, perTurn) + ctx.p.wPathExposure * plan.threat.at(h) + via.cost;
      if (best === undefined || cost < best.cost - EPS) best = { h, cost, via };
    }
    if (best) {
      if (!offboard && end && tooExposed(ctx, plan, here, best.h, best.via)) return end;
      return steps.get(best.h)!;
    }
  }

  // (c) No legal step on a path: end. An off-board stack never ends off board: its on-map step nearest a goal.
  if (offboard) {
    const best = argmin([...steps.keys()].sort(), (h) => nearestGoal(env, h, goals));
    if (best !== undefined) return steps.get(best)!;
  }
  return end ?? null;
}

// ---------------------------------------------------------------------------------------------------------------------
// advance, cc.declare

function chooseAdvance(ctx: H2Context, plan: TurnPlan, legal: Action[]): Action | null {
  const { env } = ctx;
  const advances = legal.filter((a) => a.type === 'advance' && a.beneath === undefined && typeof a.to === 'string');
  if (advances.length === 0) return null;
  const scene = sceneOf(ctx);
  const exits = exitGoalHexes(plan);
  const toOf = (a: Action): HexId => hexOfLoc(a.to as string);
  const byTo = (x: Action, y: Action): number => (toOf(x) < toOf(y) ? -1 : toOf(x) > toOf(y) ? 1 : 0);
  // The advances of each group of units; whole stacks (most units) first, then by key.
  const groups = new Map<string, Action[]>();
  for (const a of advances) {
    const k = [...((a.units as PieceId[] | undefined) ?? [])].sort().join(',');
    if (k !== '') groups.set(k, [...(groups.get(k) ?? []), a]);
  }
  const keys = [...groups.keys()].sort((x, y) => y.split(',').length - x.split(',').length || (x < y ? -1 : x > y ? 1 : 0));
  const done = new Set<PieceId>();
  for (const k of keys) {
    const units = k.split(',');
    // Only the largest group of each stack is considered: a sub-group of a stack already considered (as a whole) is
    // skipped, whether or not the whole advanced (a stack is never split by the Advance Phase).
    if (units.some((u) => done.has(u))) continue;
    units.forEach((u) => done.add(u));
    const acts = groups.get(k)!.slice().sort(byTo);
    const hex = unitHex(env, units[0]!);
    if (hex === null) continue;
    const a = assignmentOf(plan, units);
    if (isOffboard(env, units[0]!)) {
      // An entering stack still off board: onto the map, the hex nearest a goal (it is eliminated otherwise).
      let goals = goalsOf(ctx, plan, a, scene);
      if (goals.length === 0) goals = plan.goalHexes;
      const best = argmin(acts, (x) => nearestGoal(env, toOf(x), goals));
      if (best) return best;
      continue;
    }
    if (!units.every((u) => plan.byUnit.get(u)?.role === 'maneuver')) continue;
    // On an exit goal hex: advance off the map.
    if (exits.has(hex)) {
      const off = acts.find((x) => offMap(env, x.to));
      if (off) return off;
    }
    const goals = goalsOf(ctx, plan, a, scene);
    if (goals.includes(hex)) continue;
    const allowed = (h: HexId): boolean => ctx.p.useCcAdvance || !scene.enemyAt.has(h);
    const intoGoal = acts.find((x) => goals.includes(toOf(x)) && allowed(toOf(x)));
    if (intoGoal) return intoGoal;
    const path = pathFrom(ctx, plan, scene, units, hex, goals);
    const next = path.reachable && path.hexes.length >= 2 ? path.hexes[1]! : null;
    if (next === null || !allowed(next)) continue;
    const step = acts.find((x) => toOf(x) === next);
    if (step) return step;
  }
  return null;
}

interface CcAttack {
  attackers: PieceId[];
  targets: PieceId[];
}

function chooseCc(ctx: H2Context, plan: TurnPlan, legal: Action[]): Action | null {
  const decls = legal.filter((a) => a.type === 'cc.declare');
  if (decls.length === 0) return null;
  const none = decls.find((a) => ((a.attacks as CcAttack[] | undefined) ?? []).length === 0) ?? null;
  // `fixCcAttack`: whatever the units' roles and the hex, a declaration with attacks is taken when the rules list one.
  const everyone = ctx.p.fixCcAttack === 1;
  const hex = (ctx.env.state.ext[CC_KEY] as { hex?: HexId } | undefined)?.hex;
  if (!everyone && (hex === undefined || !plan.goalHexes.includes(hex))) return none;
  let best: Action | null = null;
  let bestN = 0;
  for (const d of decls) {
    const attackers = ((d.attacks as CcAttack[] | undefined) ?? []).flatMap((x) => x.attackers);
    if (attackers.length === 0 || !attackers.every((u) => plan.byUnit.get(u)?.role === 'maneuver')) continue;
    if (attackers.length > bestN) {
      best = d;
      bestN = attackers.length;
    }
  }
  if (best === null && everyone) best = decls.find((a) => ((a.attacks as CcAttack[] | undefined) ?? []).length > 0) ?? null;
  return best ?? none;
}

/**
 * The movement action to take (`move.start` / `move.step` / `move.end` / `advance` / `cc.declare`), or null when the
 * decision offers none of them, the moving stack is a vehicle, or no stack should start (the dispatcher ends the phase).
 */
export function chooseMove(ctx: H2Context, plan: TurnPlan, legal: Action[]): Action | null {
  const ms = ctx.env.state.ext[MOVE_KEY] as MoveState | undefined;
  if (ms && legal.some((a) => a.type === 'move.step' || a.type === 'move.end' || a.type === 'move.exit')) {
    if (ms.vehicle || ms.units.some((u) => isVehicle(ctx.env, u))) return null;
    return chooseStep(ctx, plan, legal, ms);
  }
  if (legal.some((a) => a.type === 'move.start')) return chooseStart(ctx, plan, legal);
  if (legal.some((a) => a.type === 'advance')) return chooseAdvance(ctx, plan, legal);
  if (legal.some((a) => a.type === 'cc.declare')) return chooseCc(ctx, plan, legal);
  return null;
}
