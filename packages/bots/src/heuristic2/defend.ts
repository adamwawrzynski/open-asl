/**
 * Defender postures of Heuristic 2 (the side has no offensive victory conditions), read from the attacker's goal tree
 * (diagnosis §5.6):
 *  - `hold` (the attacker must control / occupy): stacks on the attacker's goal hexes stay there, the others either
 *    support (they see the approaches) or walk to an unoccupied goal hex; a goal hex the attacker has taken is
 *    counterattacked when the local force ratio allows it;
 *  - `exit` (the attacker must exit): stacks block the attacker's cheapest routes to the exit, never on the exit itself;
 *  - `clear` (the attacker must kill or clear): every stack holds in place and the plan's veto penalty is raised by
 *    `wPreserve` (a lower stop threshold). With `fixClearPosture` 1 and EVERY active leaf of verb `clear` (`noGoodOrderEnemyIn`,
 *    `clearAreas`: the defender wins by keeping a unit in the area) the posture is `hold` on the condition's area hexes instead
 *    (`areaPosture`): stacks outside walk to the nearest free area hex not exposed beyond the stop threshold, stacks inside stay,
 *    and the `wPreserve` penalty stays. `afv`, `killCvp`, and a mix of them with `clear`, keep the `clear` posture.
 * Only the redacted view is read; ties are broken by stack key and hex id, never by the RNG.
 */
import type { HexId, QueryEnv, SideId } from '@asl/engine';
import { controlledHexes, statics } from '@asl/rules';
import type { Heuristic2Params } from './params';
import { findPath } from './path';
import { goalHexesFor, hexDistance, stackRange } from './plan';
import type { Assignment, StackInfo } from './roles';
import { buildThreatMap, enemyStacks } from './threat';
import type { ThreatMap } from './threat';
import { stopThreshold } from './turns';
import type { TurnBudget } from './turns';
import type { Goal, GoalTree, GoalVerb } from './vc';
import { selectActive } from './vc';

export type Posture = 'hold' | 'exit' | 'clear';

/** Attacker verbs that leave the defender nothing to hold: preserve the force instead. */
const CLEAR_VERBS: ReadonlySet<GoalVerb> = new Set(['clear', 'afv', 'killCvp']);

/** Attacker verbs whose targets are hexes the defender can lose (Control) and take back. */
const CONTROL_VERBS: ReadonlySet<GoalVerb> = new Set(['control', 'vpTally']);

const sortedUnique = (hs: Iterable<HexId>): HexId[] => [...new Set(hs)].sort();
const byStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The attacker's active leaves with every goal costing 1 (no hysteresis): the first branch of every OR. Leaves the
 * attacker has already achieved stay (except `exit`, which cannot be undone): the defender can still take the goal
 * back, so an achieved goal must neither flip the posture to `clear` nor drop its goal hexes.
 */
function opponentLeaves(opponent: GoalTree, keepAchieved: boolean): Goal[] {
  return selectActive(opponent, () => 1, new Set(), 0, keepAchieved).leaves;
}

/**
 * The posture against `opponent`: `exit` when an active leaf (unit cost) has verb `exit`; else `clear` when every
 * active leaf verb is `clear`, `afv` or `killCvp` (or there is none: only vetoes, or an exit already achieved); else
 * `hold`. An achieved Control / presence / ... leaf counts as active (see `opponentLeaves`), unless `keepAchieved` is
 * false (`pDefKeepAchieved` 0: Heuristic 2.0, which dropped it).
 */
export function defenderPosture(opponent: GoalTree, keepAchieved = true): Posture {
  const leaves = opponentLeaves(opponent, keepAchieved);
  if (leaves.some((l) => l.verb === 'exit')) return 'exit';
  if (leaves.every((l) => CLEAR_VERBS.has(l.verb))) return 'clear';
  return 'hold';
}

/**
 * Counterattack orders: for each lost goal hex (in the given order) with `ratio(hex) ≥ pCounterattackRatio`, the
 * nearest (`dist`) reserve stack not yet ordered, ties by key. Stack key → lost hex; empty when no own Movement Phase is
 * left (`ownMphLeft < 1`).
 */
export function counterattackers(
  lost: HexId[],
  reserves: StackInfo[],
  ratio: (hex: HexId) => number,
  dist: (a: HexId, b: HexId) => number,
  budget: TurnBudget,
  p: Heuristic2Params,
): Map<string, HexId> {
  const out = new Map<string, HexId>();
  if (budget.ownMphLeft < 1) return out;
  for (const hex of lost) {
    if (!(ratio(hex) >= p.pCounterattackRatio)) continue;
    let best: StackInfo | undefined;
    let bestD = Infinity;
    for (const s of reserves) {
      if (out.has(s.key)) continue;
      const d = dist(s.hex, hex);
      if (!Number.isFinite(d)) continue;
      if (best === undefined || d < bestD || (d === bestD && s.key < best.key)) {
        best = s;
        bestD = d;
      }
    }
    if (best) out.set(best.key, hex);
  }
  return out;
}

/**
 * Counterattack orders as `defendAssignments` gives them: `counterattackers` with `dist` = `reach` (the path cost, or
 * Infinity when the stack cannot reach the hex this turn) and, as the force ratio of a lost hex, the FP of the one stack
 * `counterattackers` sends there (the nearest reaching stack not yet ordered, ties by key) over `foeFp(hex)` (the visible
 * enemy FP in and next to it); Infinity for an empty hex with a stack to send, 0 without one. Stacks are consumed in
 * the order of `lost`, exactly as `counterattackers` consumes them.
 */
export function planCounterattack(
  lost: HexId[],
  reserves: StackInfo[],
  reach: (s: StackInfo, hex: HexId) => number,
  foeFp: (hex: HexId) => number,
  budget: TurnBudget,
  p: Heuristic2Params,
): Map<string, HexId> {
  const atHex = new Map<HexId, StackInfo[]>();
  for (const s of reserves) atHex.set(s.hex, [...(atHex.get(s.hex) ?? []), s]);
  /**
   * `counterattackers` sees hexes only: the cheapest reach of the reserve stacks in hex `a` (one per hex on the map, as a
   * rule). With two stacks in `a` it may belong to a different stack than the one its key tie-break picks; such an order
   * is dropped below (the stack picked must itself reach `hex` this turn).
   */
  const dist = (a: HexId, b: HexId): number => Math.min(Infinity, ...(atHex.get(a) ?? []).map((s) => reach(s, b)));
  const used = new Set<string>();
  const ratio = (hex: HexId): number => {
    let pick: StackInfo | undefined;
    let pickD = Infinity;
    for (const s of reserves) {
      if (used.has(s.key)) continue;
      const d = dist(s.hex, hex);
      if (!Number.isFinite(d)) continue;
      if (pick === undefined || d < pickD || (d === pickD && s.key < pick.key)) {
        pick = s;
        pickD = d;
      }
    }
    if (!pick) return 0;
    const foe = foeFp(hex);
    const r = foe > 0 ? pick.fp / foe : Infinity;
    // `counterattackers` orders this very stack when the ratio passes: mirror its consumption.
    if (r >= p.pCounterattackRatio) used.add(pick.key);
    return r;
  };
  const orders = counterattackers(lost, reserves, ratio, dist, budget, p);
  for (const [key, hex] of orders) {
    const s = reserves.find((r) => r.key === key);
    if (!s || !Number.isFinite(reach(s, hex))) orders.delete(key);
  }
  return orders;
}

const inPlace = (stack: StackInfo): Assignment => ({ stack, role: 'hold', goalId: null, goalHex: stack.hex, path: null });
const holdAt = (stack: StackInfo, goalHex: HexId | null): Assignment => ({ stack, role: 'hold', goalId: null, goalHex, path: null });

/** The hex of `from` nearest to `hex` (ties by hex id); undefined when `from` is empty. */
function nearestOf(env: QueryEnv, hex: HexId, from: readonly HexId[]): HexId | undefined {
  let best: HexId | undefined;
  let bestD = Infinity;
  for (const h of from) {
    const d = hexDistance(env, hex, h);
    if (best === undefined || d < bestD || (d === bestD && h < best)) {
      best = h;
      bestD = d;
    }
  }
  return best;
}

function losClear(env: QueryEnv, from: HexId, to: HexId): boolean {
  if (from === to) return true;
  return env.query('los.trace', { from, to }, { clear: true, hindrance: 0, parts: [] }).clear;
}

export interface DefendResult {
  posture: Posture;
  assignments: Assignment[];
  /** The attacker's goal hexes of the posture (plus the lost hexes being counterattacked). */
  goalHexes: HexId[];
  /** Added to the plan's veto penalty: `wPreserve` in the `clear` posture, else 0. */
  extraPenalty: number;
}

/**
 * Roles of a defending side from the attacker's goal tree (see the module comment). The goal hexes of `hold` and
 * `clear` are the attacker's own (`goalHexesFor` on the attacker's side of the view); those of `exit` the hexes of the
 * attacker's cheapest paths to its exit hexes at distance ≥ 2 from every exit hex and free of visible attackers.
 */
export function defendAssignments(
  env: QueryEnv,
  side: SideId,
  stacks: StackInfo[],
  opponent: GoalTree,
  threat: ThreatMap,
  budget: TurnBudget,
  p: Heuristic2Params,
): DefendResult {
  const keepAchieved = p.pDefKeepAchieved !== 0;
  const posture = defenderPosture(opponent, keepAchieved);
  const opp = opponent.side;
  const leaves = opponentLeaves(opponent, keepAchieved);
  const map = statics(env).map;
  const attackerGoals = (): HexId[] => (opp === '' ? [] : sortedUnique(leaves.flatMap((l) => goalHexesFor(env, opp, l, p))));

  // `fixClearPosture`: every active leaf of the attacker is a `clear` one: the defender holds the condition's area (see the module comment).
  const areaHexes = posture === 'clear' && p.fixClearPosture === 1 && leaves.length > 0 && leaves.every((l) => l.verb === 'clear') ? sortedUnique(leaves.flatMap((l) => l.area ?? [])).filter((h) => !!map.hex(h)) : [];
  const areaPosture = areaHexes.length > 0;

  if (posture === 'clear' && !areaPosture) {
    return { posture, assignments: stacks.map(inPlace), goalHexes: attackerGoals(), extraPenalty: p.wPreserve };
  }

  const enemies = enemyStacks(env, side, p);
  const enemyAt = new Set(enemies.map((s) => s.hex));

  if (posture === 'exit') {
    const exits = sortedUnique(leaves.flatMap((l) => (l.verb === 'exit' ? (l.exit?.hexes ?? []) : []))).filter((h) => !!map.hex(h));
    const goals = new Set<HexId>();
    if (exits.length > 0) {
      // The attacker's view of the danger: the fire of our own stacks.
      const attThreat = buildThreatMap(env, opp, p);
      const attEnemies = enemyStacks(env, opp, p);
      for (const a of attackerSources(env, opp)) {
        const r = findPath(env, opp, { units: a.units, from: a.from, goals: exits, threat: attThreat, enemies: attEnemies }, p);
        if (!r.reachable) continue;
        for (const h of r.hexes) {
          if (!map.hex(h) || enemyAt.has(h)) continue;
          if (exits.every((x) => hexDistance(env, h, x) >= 2)) goals.add(h);
        }
      }
    }
    const goalHexes = sortedUnique(goals);
    // The block nearest the exit first: goal hexes by their distance to the nearest exit hex (then id), each taken by
    // the nearest unbroken stack not yet placed (ties by key); stacks left over hold on the goal hex nearest to them.
    const exitDist = (h: HexId): number => Math.min(...exits.map((x) => hexDistance(env, h, x)));
    const ranked = goalHexes.map((h) => ({ h, d: exitDist(h) })).sort((a, b) => a.d - b.d || byStr(a.h, b.h));
    const placed = new Map<string, HexId>();
    // Leader-only stacks (no FP) do not block.
    const able = stacks.filter((s) => !s.broken && s.fp > 0);
    for (const { h } of ranked) {
      let best: StackInfo | undefined;
      let bestD = Infinity;
      for (const s of able) {
        if (placed.has(s.key)) continue;
        const d = hexDistance(env, s.hex, h);
        if (best === undefined || d < bestD || (d === bestD && s.key < best.key)) {
          best = s;
          bestD = d;
        }
      }
      if (!best) break;
      placed.set(best.key, h);
    }
    const assignments = stacks.map((s): Assignment => {
      if (s.broken || s.fp <= 0) return inPlace(s);
      const g = placed.get(s.key) ?? nearestOf(env, s.hex, goalHexes);
      return g === undefined ? inPlace(s) : holdAt(s, g);
    });
    return { posture, assignments, goalHexes, extraPenalty: 0 };
  }

  // hold (with `areaPosture`: the `clear` posture of an area condition, whose goal hexes are the area)
  const goals = areaPosture ? areaHexes : attackerGoals();
  const goalSet = new Set(goals);
  const owners = controlledHexes(env);
  const lost = sortedUnique(leaves.filter((l) => CONTROL_VERBS.has(l.verb)).flatMap((l) => l.targets.flatMap((t) => t.hexes))).filter(
    (h) => !!map.hex(h) && owners[h] === opp,
  );
  const result = new Map<string, Assignment>();
  for (const s of stacks) if (s.broken || (!s.offboard && goalSet.has(s.hex))) result.set(s.key, inPlace(s));

  // Counterattack the lost hexes: own FP that reaches the hex this turn against the visible enemy FP in and next to it.
  const reserves = stacks.filter((s) => !result.has(s.key) && !s.offboard && s.fp > 0);
  const pathTo = new Map<string, ReturnType<typeof findPath>>();
  const pathOf = (s: StackInfo, hex: HexId) => {
    const k = `${s.key}|${hex}`;
    let r = pathTo.get(k);
    if (!r) {
      r = findPath(env, side, { units: s.units, from: s.hex, goals: [hex], threat, enemies }, p);
      pathTo.set(k, r);
    }
    return r;
  };
  // A stack counts for a lost hex only when its path reaches it this turn; its distance is then the path cost.
  const reach = (st: StackInfo, hex: HexId): number => {
    const r = pathOf(st, hex);
    return r.reachable && r.turnsNeeded <= 1 ? r.cost : Infinity;
  };
  const foeFp = (hex: HexId): number => {
    let foe = 0;
    for (const e of enemies) if (hexDistance(env, e.hex, hex) <= 1) foe += e.fp;
    return foe;
  };
  const attacks = planCounterattack(lost, reserves, reach, foeFp, budget, p);
  const retaken: HexId[] = [];
  for (const s of reserves) {
    const hex = attacks.get(s.key);
    if (hex === undefined) continue;
    const path = pathOf(s, hex);
    // Only a stack that reaches the hex this turn (`reach`: reachable and turnsNeeded <= 1) is sent.
    if (!Number.isFinite(reach(s, hex)) || !path.reachable) continue;
    result.set(s.key, { stack: s, role: 'maneuver', goalId: null, goalHex: hex, path });
    retaken.push(hex);
  }

  // The others: SUPPORT when they see an approach hex (next to a goal hex) within their normal range, else HOLD on the
  // nearest unoccupied goal hex (one stack per hex, nearest pairs first), else in place.
  const approaches = new Set<HexId>();
  for (const g of goals) for (const n of map.hex(g) ? map.neighbors(g) : []) if (map.hex(n) && !goalSet.has(n)) approaches.add(n);
  const approachList = [...approaches].sort();
  const sees = (s: StackInfo): boolean => {
    if (s.offboard || s.fp <= 0 || !map.hex(s.hex)) return false;
    const range = stackRange(env, s, p);
    return approachList.some((h) => map.distance(s.hex, h) <= range && losClear(env, s.hex, h));
  };
  const rest: StackInfo[] = [];
  for (const s of stacks) {
    if (result.has(s.key)) continue;
    // An area condition is decided in the area: a stack outside walks in rather than supporting from outside.
    if (!areaPosture && sees(s)) result.set(s.key, { stack: s, role: 'support', goalId: null, goalHex: null, path: null });
    else rest.push(s);
  }
  const ownAt = new Set(stacks.filter((s) => !s.offboard).map((s) => s.hex));
  const free = goals.filter((g) => !ownAt.has(g) && !enemyAt.has(g));
  const pairs: { s: StackInfo; g: HexId; d: number }[] = [];
  for (const s of rest) for (const g of free) pairs.push({ s, g, d: hexDistance(env, s.hex, g) });
  pairs.sort((a, b) => a.d - b.d || byStr(a.s.key, b.s.key) || byStr(a.g, b.g));
  // `areaPosture`: the stack's path reaches the hex and entering it does not draw more fire than the move rule (b) of `move.ts`
  // (`tooExposed`) allows: threat(goal) - threat(here) <= `stopThreshold` of the path's slack, at the penalty of the posture.
  const areaHexOk = (s: StackInfo, g: HexId): boolean => {
    const path = pathOf(s, g);
    if (!path.reachable) return false;
    return threat.at(g) - threat.at(s.hex) <= stopThreshold(budget, budget.ownMphLeft - path.turnsNeeded, p.wPreserve, p);
  };
  const taken = new Set<HexId>();
  for (const { s, g, d } of pairs) {
    if (result.has(s.key) || taken.has(g) || !Number.isFinite(d)) continue;
    if (areaPosture && !areaHexOk(s, g)) continue;
    result.set(s.key, holdAt(s, g));
    taken.add(g);
  }
  for (const s of rest) if (!result.has(s.key)) result.set(s.key, s.offboard ? holdAt(s, nearestOf(env, s.hex, goals) ?? null) : inPlace(s));

  return {
    posture: areaPosture ? 'hold' : posture,
    assignments: stacks.map((s) => result.get(s.key)!),
    goalHexes: sortedUnique([...goals, ...retaken]),
    extraPenalty: areaPosture ? p.wPreserve : 0,
  };
}

/**
 * The attacker's stacks as `findPath` sources: infantry by hex, each vehicle alone, off-board ones from their entry
 * hex; only units with a real counter on the view (a "?" stand-in has no MF), sorted by group key.
 */
function attackerSources(env: QueryEnv, opp: SideId): { units: string[]; from: HexId }[] {
  const counters = statics(env).counters;
  const groups = new Map<string, { units: string[]; from: HexId }>();
  for (const id of Object.keys(env.state.pieces).sort()) {
    const pc = env.state.pieces[id]!;
    if (pc.side !== opp) continue;
    const d = counters[pc.defId];
    if (!d || !['squad', 'hs', 'crew', 'leader', 'vehicle'].includes(d.kind) || pc.tags['wreck'] === true) continue;
    const from = pc.loc.kind === 'hex' ? pc.loc.hex : pc.loc.kind === 'offboard' ? pc.loc.hex : undefined;
    if (!from) continue;
    const k = d.kind === 'vehicle' ? `v:${id}` : `${pc.loc.kind}:${from}`;
    let g = groups.get(k);
    if (!g) {
      g = { units: [], from };
      groups.set(k, g);
    }
    g.units.push(id);
  }
  return [...groups.keys()].sort().map((k) => groups.get(k)!);
}
