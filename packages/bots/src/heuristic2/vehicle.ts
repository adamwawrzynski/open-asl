/**
 * Vehicle handler of Heuristic 2 (lane `vehicle`): entering, moving, facing and the turret guard.
 *
 *  - Motion facing (`defMotion.*`): `defMotion.done`; Acquisition (`acq.choose`): the first legal action; `vehicle.repair`
 *    whenever legal (it is free).
 *  - `vmove.start`: off-board vehicles with an entry this turn first (`vehiclesEnter`), then MANEUVER, then RESERVE
 *    vehicles; SUPPORT and HOLD vehicles stay. A vehicle with no path to its goal does not start.
 *  - A moving vehicle: the next hex of `findPath` (vehicle units; the hexes of own vehicles are no through route, so the
 *    move does not end in a hex shared with a friend) by `move.step`; when the step is not legal, the `vmove.turn` whose
 *    VCA faces that hex; an exit step off the map when the vehicle stands on an exit hex of an active `exit` goal. The
 *    move is stopped (`vmove.stop`, then `vmove.end`) when the next hex draws more fire than `stopThreshold` allows or
 *    there is nowhere to go; before it, at most `pMaxTurretChanges` free `vmove.turret` per vehicle and Player Turn bring
 *    the main armament onto a blocker, and `vmove.smoke` covers a stop in a hex with `threat.at > 0`. A vehicle that
 *    came from off board never ends its move off board while a step onto the map is legal.
 *  - `vehicle.face` at the end of a fire phase: the hull or turret toward the nearest visible enemy stack, for a
 *    vehicle that has nothing to fire (a turn ends its fire in that phase) and, in the Prep Fire Phase, is not going to
 *    move (a turn there forbids moving this Player Turn).
 *  - Never `vmove.wreck`, `vmove.delay`, `vmove.bff`, `vmove.bffMg` or `vmove.ce`; vehicle fire is `chooseFire`'s.
 */
import { cubeDistance } from '@asl/engine';
import type { Action, Cube, HexId, Piece, PieceId, QueryEnv } from '@asl/engine';
import type { MoveState } from '@asl/rules';
import { hexOfLoc, inCoveredArc, moveState, nearestSpine, spineChange, statics, tcaOf, vcaOf, vehicleTurnCost, arcNeighbours } from '@asl/rules';
import type { H2Context } from './context';
import { demandFor } from './plan';
import type { TurnPlan } from './plan';
import { findPath } from './path';
import type { PathResult } from './path';
import { enemyStacks } from './threat';
import type { EnemyStack } from './threat';
import { stopThreshold } from './turns';

const SPINES = 6;

/** The VehicleDef of piece `p`, or null when it is not a vehicle. */
function vehicleDef(env: QueryEnv, p: Piece) {
  const d = statics(env).counters[p.defId];
  return d && d.kind === 'vehicle' ? d : null;
}

/** The cube of a map or off-board hex. */
function cubeOf(env: QueryEnv, hex: HexId): Cube | null {
  const map = statics(env).map;
  return (map.hex(hex) ?? map.offboardHex(hex))?.cube ?? null;
}

const isMapHex = (env: QueryEnv, hex: HexId): boolean => !!statics(env).map.hex(hex);

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Every string value inside `v` (the ids an action mentions). */
function strings(v: unknown, out: Set<string>): void {
  if (typeof v === 'string') out.add(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v !== null && typeof v === 'object') for (const x of Object.values(v)) strings(x, out);
}

/** Whether a legal action of a fire kind involves the vehicle or a weapon it holds. */
function vehicleCanFire(ctx: H2Context, vehicle: PieceId, legal: Action[]): boolean {
  const mine = new Set<string>([vehicle]);
  for (const p of Object.values(ctx.view.pieces)) if (p.loc.kind === 'held' && p.loc.by === vehicle) mine.add(p.id);
  for (const a of legal) {
    if (!a.type.startsWith('fire') && !a.type.startsWith('defFire')) continue;
    const ids = new Set<string>();
    strings(a, ids);
    for (const m of mine) if (ids.has(m)) return true;
  }
  return false;
}

/** The own vehicles that are not wrecks, on the map, other than `except`, by hex. */
function ownVehicleHexes(ctx: H2Context, except: PieceId): Set<HexId> {
  const out = new Set<HexId>();
  for (const p of Object.values(ctx.view.pieces)) {
    if (p.side !== ctx.side || p.id === except || p.loc.kind !== 'hex' || p.tags['wreck'] === true) continue;
    if (vehicleDef(ctx.env, p)) out.add(p.loc.hex);
  }
  return out;
}

/** The goal hexes of a vehicle: its assignment's goal hex, else every goal hex of the plan. */
function goalsOf(plan: TurnPlan, vehicle: PieceId): HexId[] {
  const a = plan.byUnit.get(vehicle);
  if (a?.goalHex) return [a.goalHex];
  return plan.goalHexes;
}

/**
 * The route of `vehicle` from `from` to `goals`: around the hexes of own vehicles (a move cannot end in a hex a friend
 * holds, so a goal hex held by one is replaced by its free neighbours); when that finds none, through them.
 */
function routeOf(ctx: H2Context, plan: TurnPlan, vehicle: PieceId, from: HexId, goals: HexId[]): PathResult {
  const { env, side, p } = ctx;
  const enemies = enemyStacks(env, side, p);
  const q = { units: [vehicle], from, goals, threat: plan.threat };
  const friends = [...ownVehicleHexes(ctx, vehicle)].sort(cmp);
  if (friends.length > 0) {
    const held = new Set(friends);
    const occupied = new Set([...friends, ...enemies.map((e) => e.hex)]);
    const free = goals.filter((g) => !held.has(g));
    const map = statics(env).map;
    const beside = goals.filter((g) => held.has(g)).flatMap((g) => map.neighbors(g).filter((n) => !occupied.has(n)));
    const blocked: EnemyStack[] = friends.map((hex) => ({ hex, units: [], fp: 0, range: 0, suppressed: true, standIn: false }));
    const target = [...new Set([...free, ...beside])].sort(cmp);
    const r = findPath(env, side, { ...q, goals: target, enemies: [...enemies, ...blocked] }, p);
    if (r.reachable) return r;
  }
  return findPath(env, side, { ...q, enemies }, p);
}

/** The main verb of the plan, as `buildTurnPlan` picks it for the roles: the active leaf with the most demand, else the first. */
function planVerb(ctx: H2Context, plan: TurnPlan): string {
  let verb: string = plan.active.leaves[0]?.verb ?? 'fallback';
  let most = 0;
  for (const l of plan.active.leaves) {
    const d = demandFor(ctx.env, l);
    if (d > most) {
      most = d;
      verb = l.verb;
    }
  }
  return verb;
}

/** The blockers of the plan that a vehicle in `here` has a clear LOS to (its own hex counts). */
function blockersInView(ctx: H2Context, plan: TurnPlan, here: HexId): HexId[] {
  return plan.blockers.filter((h) => h === here || ctx.env.query('los.trace', { from: here, to: h }, { clear: true, hindrance: 0, parts: [] }).clear);
}

/**
 * Verb `afv`: the vehicle has a blocker it sees (clear LOS) within `pAfvSupportRange`, i.e. the condition under which
 * `assignRoles` makes it SUPPORT, so it goes no nearer (hull-down support instead of a charge into the enemy's guns).
 * An enemy in range but out of LOS does not count: the vehicle could not fire at it, and as RESERVE it must be free to move.
 */
function inStandoff(ctx: H2Context, plan: TurnPlan, here: HexId): boolean {
  if (!isMapHex(ctx.env, here) || planVerb(ctx, plan) !== 'afv') return false;
  const a = cubeOf(ctx.env, here);
  if (!a) return false;
  return blockersInView(ctx, plan, here).some((h) => {
    const b = cubeOf(ctx.env, h);
    return !!b && cubeDistance(a, b) <= ctx.p.pAfvSupportRange;
  });
}

/** Whether the stop rule keeps a vehicle at the start of `path` from entering its first hex (the threat of the hex exceeds the limit). */
function tooHot(ctx: H2Context, plan: TurnPlan, path: PathResult): boolean {
  const next = path.hexes[1];
  if (next === undefined) return false;
  const slack = Math.max(0, plan.budget.ownMphLeft - path.turnsNeeded);
  return plan.threat.at(next) > stopThreshold(plan.budget, slack, plan.penalty, ctx.p);
}

/** Where a vehicle stands: its map hex, or the off-board hex it enters from. */
function whereOf(p: Piece): HexId | null {
  if (p.loc.kind === 'hex') return p.loc.hex;
  if (p.loc.kind === 'offboard' && p.loc.hex) return p.loc.hex;
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// vmove.start

/** The `vmove.start` to take: entering vehicles, then MANEUVER, then RESERVE; null when no vehicle should move. */
function startVehicle(ctx: H2Context, plan: TurnPlan, legal: Action[]): Action | null {
  type Cand = { a: Action; rank: number; turns: number; id: string };
  const cands: Cand[] = [];
  for (const a of legal) {
    if (a.type !== 'vmove.start') continue;
    const id = a.vehicle as PieceId;
    const p = ctx.view.pieces[id];
    if (!p || p.side !== ctx.side) continue;
    const from = whereOf(p);
    if (from === null) continue;
    const asg = plan.byUnit.get(id);
    const goals = goalsOf(plan, id);
    const offboard = p.loc.kind !== 'hex';
    if (offboard) {
      // It enters whatever the goal: ending the turn off board gets nothing and, with no other unit on the map, loses.
      if (!ctx.p.vehiclesEnter) continue;
      const path = goals.length > 0 ? routeOf(ctx, plan, id, from, goals) : null;
      cands.push({ a, rank: 0, turns: path?.reachable ? path.turnsNeeded : Infinity, id });
      continue;
    }
    const role = asg?.role;
    if (role !== 'maneuver' && role !== 'reserve') continue;
    if (goals.length === 0) continue;
    const path = routeOf(ctx, plan, id, from, goals);
    // A vehicle on an exit hex of an active `exit` goal starts to step off the map.
    if (!path.reachable || (path.hexes.length < 2 && !exitHere(plan, from))) continue;
    // A move that would stop at once (the first hex draws too much fire) is not started.
    if (path.hexes.length > 1 && tooHot(ctx, plan, path)) continue;
    if (inStandoff(ctx, plan, from)) continue;
    cands.push({ a, rank: role === 'maneuver' ? 1 : 2, turns: path.turnsNeeded, id });
  }
  cands.sort((x, y) => x.rank - y.rank || x.turns - y.turns || cmp(x.id, y.id));
  return cands[0]?.a ?? null;
}

// ---------------------------------------------------------------------------------------------------------------------
// A moving vehicle

/** The hull direction (VCA) that faces `to` from `from`, the fewest hexspines from `current`, among the legal turns. */
function turnToward(ctx: H2Context, legal: Action[], from: HexId, to: HexId, current: number): number | null {
  const a = cubeOf(ctx.env, from);
  const b = cubeOf(ctx.env, to);
  if (!a || !b) return null;
  let best: number | null = null;
  for (const t of legal) {
    if (t.type !== 'vmove.turn') continue;
    const vca = t.vca as number;
    if (!arcNeighbours(a, vca).some((c) => c.q === b.q && c.r === b.r && c.s === b.s)) continue;
    if (best === null || spineChange(current, vca) < spineChange(current, best) || (spineChange(current, vca) === spineChange(current, best) && vca < best)) best = vca;
  }
  return best;
}

/** The nearest hex of `hexes` to `from` (distance, then hex id); null for none. */
function nearestHex(env: QueryEnv, from: HexId, hexes: HexId[]): HexId | null {
  const a = cubeOf(env, from);
  if (!a) return null;
  let best: HexId | null = null;
  let bestD = Infinity;
  for (const h of [...hexes].sort(cmp)) {
    const c = cubeOf(env, h);
    if (!c) continue;
    const d = cubeDistance(a, c);
    if (d < bestD) {
      best = h;
      bestD = d;
    }
  }
  return best;
}

/** Most restarts of a stopped vehicle in a hex it may not end its move in, per vehicle and Player Turn. */
export const MAX_RESTARTS = 2;
/** Restarts are counted in `ctx.mem.turretChanges` under their own key (`restart|turn|vehicle`): the memory has no map of its own for them. */
export const restartKey = (ctx: H2Context, vehicle: PieceId): string => `restart|${ctx.view.turn}|${vehicle}`;

const turretKey = (ctx: H2Context, vehicle: PieceId): string => `${ctx.view.turn}|${vehicle}`;

/** The free `vmove.turret` that brings the main armament onto the nearest blocker in view, or null. */
function turretToBlocker(ctx: H2Context, plan: TurnPlan, legal: Action[], vehicle: Piece, here: HexId): Action | null {
  const d = vehicleDef(ctx.env, vehicle);
  if (!d || d.turret === 'NT' || !d.ma) return null;
  if ((ctx.mem.turretChanges.get(turretKey(ctx, vehicle.id)) ?? 0) >= ctx.p.pMaxTurretChanges) return null;
  if (!isMapHex(ctx.env, here)) return null;
  const seen = blockersInView(ctx, plan, here);
  const target = nearestHex(ctx.env, here, seen);
  const from = cubeOf(ctx.env, here);
  const to = target ? cubeOf(ctx.env, target) : null;
  if (!from || !to || target === here) return null;
  const tca = tcaOf(ctx.env, vehicle);
  if (inCoveredArc(from, tca, to)) return null;
  const s = nearestSpine(from, tca, to);
  if (s === null) return null;
  return legal.find((a) => a.type === 'vmove.turret' && a.tca === s) ?? null;
}

/** The `vmove.smoke` for a stop in a hex that draws fire: the target hex nearest to the nearest enemy for a mortar. */
function smokeAction(ctx: H2Context, legal: Action[], here: HexId): Action | null {
  const smokes = legal.filter((a) => a.type === 'vmove.smoke');
  if (smokes.length === 0) return null;
  const enemies = enemyStacks(ctx.env, ctx.side, ctx.p).map((s) => s.hex);
  let best: Action | null = null;
  let bestD = Infinity;
  for (const a of smokes) {
    const target = (a.target as HexId | undefined) ?? here;
    const near = nearestHex(ctx.env, target, enemies);
    const nc = near ? cubeOf(ctx.env, near) : null;
    const tc = cubeOf(ctx.env, target);
    const d = nc && tc ? cubeDistance(nc, tc) : Infinity;
    if (best === null || d < bestD) {
      best = a;
      bestD = d;
    }
  }
  return best;
}

/** The action that ends the move of a vehicle standing in `here`: turret and smoke first, then `vmove.end` / `vmove.stop`. */
function endMove(ctx: H2Context, plan: TurnPlan, legal: Action[], vehicle: Piece, here: HexId): Action | null {
  const free = turretToBlocker(ctx, plan, legal, vehicle, here);
  if (free) {
    const k = turretKey(ctx, vehicle.id);
    ctx.mem.turretChanges.set(k, (ctx.mem.turretChanges.get(k) ?? 0) + 1);
    return free;
  }
  if (isMapHex(ctx.env, here) && plan.threat.at(here) > 0) {
    const smoke = smokeAction(ctx, legal, here);
    if (smoke) return smoke;
  }
  return legal.find((a) => a.type === 'vmove.end') ?? legal.find((a) => a.type === 'vmove.stop') ?? legal.find((a) => a.type === 'move.end') ?? null;
}

/** The map hexes `to` of the legal `move.step`s, with whether each steps off the map. */
function stepTargets(ctx: H2Context, legal: Action[]): { a: Action; hex: HexId; off: boolean }[] {
  const out: { a: Action; hex: HexId; off: boolean }[] = [];
  const map = statics(ctx.env).map;
  for (const a of legal) {
    if (a.type !== 'move.step') continue;
    const hex = hexOfLoc(a.to as string);
    out.push({ a, hex, off: !map.hex(hex) && !!map.offboardHex(hex) });
  }
  return out;
}

/** The leaf of the active goals, if any, whose exit hexes include `hex`. */
function exitHere(plan: TurnPlan, hex: HexId): boolean {
  return plan.active.leaves.some((l) => l.verb === 'exit' && (l.exit?.hexes ?? l.targets.flatMap((t) => t.hexes)).includes(hex));
}

/** MP for the vehicle to enter `to` from the map hex `from`, or from the off-board hex `off` when `from` is null. */
function stepCost(ctx: H2Context, unit: PieceId, from: HexId | null, off: HexId, to: HexId): number {
  return ctx.env.query('move.cost', from ? { unit, from, to, viaRoad: false } : { unit, from: null, off, to, viaRoad: false }, Infinity);
}

/**
 * The least MP the vehicle needs to leave the map hex `hex` again with the hull at `vca`: the entry cost of a
 * neighbour (or, on an exit hex of an active `exit` goal, of the off-board hex beyond) plus the turn that faces it
 * (Infinity when none can be entered).
 */
function cheapestLeave(ctx: H2Context, plan: TurnPlan, unit: PieceId, hex: HexId, vca: number): number {
  const map = statics(ctx.env).map;
  const blocked = new Set(enemyStacks(ctx.env, ctx.side, ctx.p).map((st) => st.hex));
  const from = cubeOf(ctx.env, hex);
  if (!from) return Infinity;
  const targets = map.neighbors(hex).filter((n) => !blocked.has(n) && ctx.env.query('hex.inPlay', { hex: n }, true));
  if (exitHere(plan, hex)) for (const o of map.offboard('N,E,S,W')) if (map.offboardNeighbors(o.id).onboard.includes(hex)) targets.push(o.id);
  let best = Infinity;
  for (const n of targets) {
    const to = cubeOf(ctx.env, n);
    if (!to) continue;
    let spines = Infinity;
    for (let k = 0; k < SPINES; k++) if (arcNeighbours(from, k).some((c) => c.q === to.q && c.r === to.r && c.s === to.s)) spines = Math.min(spines, spineChange(vca, k));
    if (!Number.isFinite(spines)) continue;
    best = Math.min(best, stepCost(ctx, unit, hex, hex, n) + vehicleTurnCost(ctx.env, hex, spines));
  }
  return best;
}

/** The decision of a moving vehicle. */
function moveVehicle(ctx: H2Context, plan: TurnPlan, legal: Action[], ms: MoveState): Action | null {
  const unit = ms.units[0]!;
  const vehicle = ctx.view.pieces[unit];
  // The enemy's moving vehicle is the defender's business (Defensive First Fire), not a move to make.
  if (!vehicle || vehicle.side !== ctx.side) return null;
  const vm = ms.vehicle!;
  const here: HexId | null = ms.hex ?? ms.off ?? whereOf(vehicle);
  if (here === null) return legal.find((a) => a.type === 'vmove.end') ?? null;
  const onMap = isMapHex(ctx.env, here);
  const steps = stepTargets(ctx, legal);
  const left = (ms.allowance[unit] ?? 0) - (ms.spent[unit] ?? 0);
  const friends = ownVehicleHexes(ctx, unit);

  // Stopped (it paid the stop MP, or stalled, bogged or never started): the move ends, but not in a hex that holds a
  // friendly vehicle: then it starts again and moves on.
  if (vm.stopped) {
    const end = legal.find((a) => a.type === 'vmove.end');
    if (end) return end;
    // Stopped where it may not end (a friendly vehicle holds the hex): start again, but not more than `MAX_RESTARTS` times a
    // Player Turn, else a vehicle with no way on would cycle start/stop until the loop cap.
    const start = legal.find((a) => a.type === 'vmove.start');
    const k = restartKey(ctx, unit);
    const n = ctx.mem.turretChanges.get(k) ?? 0;
    if (start && n < MAX_RESTARTS) {
      ctx.mem.turretChanges.set(k, n + 1);
      return start;
    }
    return legal.find((a) => a.type === 'move.end') ?? null;
  }

  // An exit step off the map: the vehicle stands on an exit hex of an active `exit` goal.
  if (onMap && exitHere(plan, here)) {
    const exit = steps.find((s) => s.off);
    if (exit) return exit.a;
  }

  const goals = goalsOf(plan, unit);
  const path = goals.length > 0 ? routeOf(ctx, plan, unit, here, goals) : null;
  const next = path && path.reachable && path.hexes.length > 1 ? path.hexes[1]! : null;
  const entering = !onMap;

  // Whether to go on: an entering vehicle always does; a vehicle on the map stops when the next hex draws more fire
  // than the stop rule allows, or when it has nowhere to go.
  let go = next !== null;
  if (go && !entering && !friends.has(here)) {
    if (path && tooHot(ctx, plan, path)) go = false;
    if (inStandoff(ctx, plan, here)) go = false;
  }
  // Not into a hex that holds a friendly vehicle with too few MP left to leave it again: a move cannot end there (one
  // vehicle per side per hex at the end of the MPh), and only `vmove.wreck` would resolve the clash.
  if (go && next !== null && friends.has(next) && !friends.has(here)) {
    const stepMp = stepCost(ctx, unit, ms.hex ?? null, here, next);
    // The hull then faces the hex it entered: the turn the way out needs is part of the price.
    const cur = vcaOf(vehicle);
    const facing = steps.some((st) => st.hex === next) ? cur : (turnToward(ctx, legal, here, next, cur) ?? cur);
    const turn = facing === cur ? 0 : vehicleTurnCost(ctx.env, ms.hex ?? null, spineChange(cur, facing));
    if (left - turn - stepMp < cheapestLeave(ctx, plan, unit, next, facing)) go = false;
  }
  if (!go && friends.has(here) && !entering) go = next !== null;

  if (go && next !== null) {
    const step = steps.find((s) => s.hex === next && !s.off);
    if (step) return step.a;
    // Turn to face the hex, when MP are left for the turn and the step.
    const cur = vcaOf(vehicle);
    const vca = turnToward(ctx, legal, here, next, cur);
    if (vca !== null) {
      const cost = vehicleTurnCost(ctx.env, ms.hex ?? null, spineChange(cur, vca));
      const stepMp = stepCost(ctx, unit, ms.hex ?? null, here, next);
      if (cost + stepMp <= left) return legal.find((a) => a.type === 'vmove.turn' && a.vca === vca) ?? null;
    }
  }

  // An entering vehicle takes any legal step onto the map (the nearest to its goal) rather than stay off board.
  if (entering) {
    const onto = steps.filter((s) => !s.off && isMapHex(ctx.env, s.hex));
    if (onto.length > 0) {
      const target = goals.length > 0 ? goals : plan.goalHexes;
      const score = (h: HexId): number => {
        const g = nearestHex(ctx.env, h, target);
        const a = g ? cubeOf(ctx.env, g) : null;
        const b = cubeOf(ctx.env, h);
        return a && b ? cubeDistance(a, b) : 0;
      };
      onto.sort((x, y) => score(x.hex) - score(y.hex) || cmp(x.hex, y.hex));
      return onto[0]!.a;
    }
    // No step: turn toward the nearest goal side so a later one is legal.
    const target = nearestHex(ctx.env, here, goals.length > 0 ? goals : plan.goalHexes);
    if (target) {
      const vca = turnToward(ctx, legal, here, target, vcaOf(vehicle));
      if (vca !== null) return legal.find((a) => a.type === 'vmove.turn' && a.vca === vca) ?? null;
    }
  }

  return endMove(ctx, plan, legal, vehicle, here);
}

// ---------------------------------------------------------------------------------------------------------------------
// vehicle.face

/** The nearest visible enemy stack to `from` (distance, then hex id). */
function nearestEnemy(ctx: H2Context, from: HexId): EnemyStack | null {
  const a = cubeOf(ctx.env, from);
  if (!a) return null;
  let best: EnemyStack | null = null;
  let bestD = Infinity;
  for (const s of enemyStacks(ctx.env, ctx.side, ctx.p)) {
    const c = cubeOf(ctx.env, s.hex);
    if (!c) continue;
    const d = cubeDistance(a, c);
    if (d < bestD) {
      best = s;
      bestD = d;
    }
  }
  return best;
}

/** The `vehicle.face` that turns a vehicle (turret first, then hull) toward the nearest visible enemy stack. */
function faceVehicle(ctx: H2Context, plan: TurnPlan, legal: Action[]): Action | null {
  const faces = legal.filter((a) => a.type === 'vehicle.face');
  if (faces.length === 0) return null;
  const ids = [...new Set(faces.map((a) => a.vehicle as PieceId))].sort(cmp);
  for (const id of ids) {
    const p = ctx.view.pieces[id];
    if (!p || p.loc.kind !== 'hex') continue;
    // A turn in the Prep Fire Phase forbids moving this Player Turn: only for a vehicle that stays.
    if (ctx.view.phase === 'PFPh') {
      const role = plan.byUnit.get(id)?.role;
      if (role !== 'support' && role !== 'hold') continue;
    }
    // A turn ends the vehicle's fire in the phase.
    if (vehicleCanFire(ctx, id, legal)) continue;
    const here = p.loc.hex;
    const enemy = nearestEnemy(ctx, here);
    const from = cubeOf(ctx.env, here);
    const to = enemy ? cubeOf(ctx.env, enemy.hex) : null;
    if (!from || !to) continue;
    for (const key of ['tca', 'vca'] as const) {
      const cur = key === 'tca' ? tcaOf(ctx.env, p) : vcaOf(p);
      if (inCoveredArc(from, cur, to)) continue;
      const s = nearestSpine(from, cur, to);
      if (s === null || s < 0 || s >= SPINES) continue;
      const a = faces.find((x) => x.vehicle === id && x[key] === s);
      if (a) return a;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------

/**
 * The vehicle action to take, or null to leave the decision to the next handler: null when no `vmove.*`, `vehicle.*`,
 * `defMotion.*` or `acq.choose` action is legal and the moving stack is not a vehicle.
 */
export function chooseVehicle(ctx: H2Context, plan: TurnPlan, legal: Action[]): Action | null {
  const done = legal.find((a) => a.type === 'defMotion.done');
  if (done) return done;
  const acq = legal.find((a) => a.type === 'acq.choose');
  if (acq) return acq;
  const ms = moveState(ctx.env);
  if (ms?.vehicle) return moveVehicle(ctx, plan, legal, ms);
  if (ms) return null;
  const repair = legal.find((a) => a.type === 'vehicle.repair');
  if (repair) return repair;
  return startVehicle(ctx, plan, legal) ?? faceVehicle(ctx, plan, legal);
}
