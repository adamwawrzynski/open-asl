/**
 * Victory-condition goal tree of Heuristic 2. The scenario's victory conditions (read through `observeVictory` on the
 * redacted view, so only what the side may know) become a tree of goals with a verb (what the plan has to do),
 * progress, the targets the plan can walk or shoot at, and soft vetoes (casualty and loss-ratio conditions, which are
 * penalties, never hard constraints). `selectActive` picks the branch to pursue with hysteresis.
 */
import type { HexId, QueryEnv, SideId } from '@asl/engine';
import { UNKNOWN_DEF_ID, observeCondition, statics, vehicleExitVp } from '@asl/rules';
import type { VictoryCondition, VictoryObservation, VictoryTarget } from '@asl/rules';

export type GoalVerb =
  | 'all'
  | 'any'
  | 'control'
  | 'exit'
  | 'clear'
  | 'presence'
  | 'losFp'
  | 'guns'
  | 'vpTally'
  | 'together'
  | 'afv'
  | 'killCvp'
  | 'veto'
  | 'fallback';

/** Verbs of goals the attacker can reach and the defender still undo before the end of the game. */
export const REVERSIBLE_VERBS: ReadonlySet<GoalVerb> = new Set<GoalVerb>(['control', 'presence', 'together', 'vpTally', 'clear']);

/** What the plan has to do for each victory-condition kind; a kind not listed here (`custom`) is a `fallback`. */
export const VERB_OF_KIND: Readonly<Record<string, GoalVerb>> = {
  all: 'all',
  any: 'any',
  controlHexes: 'control',
  controlBuildings: 'control',
  occupyGunHexes: 'control',
  exitVp: 'exit',
  exitForce: 'exit',
  noGoodOrderEnemyIn: 'clear',
  clearAreas: 'clear',
  goodOrderVp: 'presence',
  squadEquivalentsIn: 'presence',
  losFirepower: 'losFp',
  gunsEliminatedOrCaptured: 'guns',
  vpTally: 'vpTally',
  forcesInBuilding: 'together',
  afvLead: 'afv',
  mobileAfv: 'afv',
  eliminateCvp: 'killCvp',
  cvpBelow: 'veto',
  fewerLosses: 'veto',
  fewerMmcLost: 'veto',
};

/** The condition kinds of the arena (starter-kit) scenarios; each has a handler in the goal tree. */
export const HANDLED_VC_KINDS: readonly string[] = [
  'all',
  'any',
  'cvpBelow',
  'controlHexes',
  'noGoodOrderEnemyIn',
  'exitForce',
  'goodOrderVp',
  'controlBuildings',
  'exitVp',
  'losFirepower',
  'gunsEliminatedOrCaptured',
  'vpTally',
  'forcesInBuilding',
  'fewerMmcLost',
  'clearAreas',
  'fewerLosses',
  'afvLead',
];

export interface Goal {
  /** The observation id: the index path in the scenario's victory list (`0`, `0.1`, ...). */
  id: string;
  vcKind: string;
  verb: GoalVerb;
  side: SideId;
  achieved: boolean;
  immediate: boolean;
  /**
   * The condition's primary count and what it must reach (`required` is null while hidden or without a number). For
   * `clear` of one area `current` is the holders left (stand-ins included) and `required` the number allowed; for
   * `clearAreas` `current` is the areas surely clear; for `afv` `required` is the enemy's losses; for a composite
   * `current` is the number of achieved children. `required` is null while hidden or unknown, e.g. a `guns` goal
   * while no qualifying Gun is known to the side.
   */
  current: number;
  required: number | null;
  /**
   * In [0, 1]; an `all` is the minimum, an `any` the maximum of its non-veto children (vetoes are soft penalties and
   * never cap progress; a veto's own progress is its margin).
   */
  progress: number;
  /**
   * The places the plan can walk to or shoot at. For `clear`: one target per hex of a visible holder or "?" stand-in
   * in the area; a stand-in is counted as a possible holder (conservative), so an area defended only by concealed
   * units is neither achieved nor full progress. For `together` (`forcesInBuilding`): only the single most promising
   * building (the most groups already there, then the lowest id), never every building on the map.
   */
  targets: VictoryTarget[];
  /**
   * Only for a `clear` goal: every hex of the area(s) the condition is about (`noGoodOrderEnemyIn`: its area; `clearAreas`: all its
   * areas), sorted and unique, whatever their holders: `targets` keeps only the hexes with a holder. `fixClearPosture` (the defender)
   * walks to the free ones; nothing else reads it.
   */
  area?: HexId[];
  children: Goal[];
  exit?: { hexes: HexId[]; afvVpRequired: number; afvVpCurrent: number };
  veto?: { current: number; limit: number; margin: number };
}

export interface GoalTree {
  side: SideId;
  /** The side has victory conditions of its own. */
  offensive: boolean;
  /** The side's top-level conditions: an OR. */
  roots: Goal[];
  /** Every `veto` goal anywhere in `roots`. */
  vetoes: Goal[];
}

const clamp01 = (x: number): number => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

/** `current / required` in [0, 1]; nothing required counts as done, a hidden requirement as no progress. */
function ratio(current: number, required: number | null): number {
  if (required === null) return 0;
  if (required <= 0) return 1;
  return clamp01(current / required);
}

type Metric = VictoryObservation['metrics'][number];

function metricOf(obs: VictoryObservation | null, id?: string): Metric | undefined {
  if (!obs) return undefined;
  return id === undefined ? obs.metrics[0] : obs.metrics.find((m) => m.id === id);
}

/** Observation of one condition, `null` when the rules cannot observe it (`custom`). */
function observe(env: QueryEnv, vc: VictoryCondition, id: string): VictoryObservation | null {
  try {
    return observeCondition(env, vc, id);
  } catch {
    return null;
  }
}

/**
 * The enemy units counted for a `clear` goal: per hex of a visible holder or "?" stand-in inside each target area.
 * `standIns` is the number of stand-ins per target (area) id: the rules never count them as holders.
 */
function clearTargets(env: QueryEnv, side: SideId, obs: VictoryObservation): { targets: VictoryTarget[]; standIns: Map<string, number> } {
  const { counters } = statics(env);
  const out: VictoryTarget[] = [];
  const standIns = new Map<string, number>();
  const ids = Object.keys(env.state.pieces).sort();
  for (const t of obs.targets) {
    const area = new Set(t.hexes);
    const holders = new Set(t.units);
    const byHex = new Map<HexId, { owner: SideId; units: string[] }>();
    let stands = 0;
    for (const id of ids) {
      const p = env.state.pieces[id]!;
      if (p.side === side || p.loc.kind !== 'hex' || !area.has(p.loc.hex)) continue;
      const stand = p.defId === UNKNOWN_DEF_ID;
      if (!stand && !holders.has(p.id)) continue;
      const d = counters[p.defId];
      if (!stand && (!d || d.kind === 'sw' || d.kind === 'gun' || p.tags['wreck'] === true)) continue;
      if (stand) stands++;
      const e = byHex.get(p.loc.hex) ?? { owner: p.side, units: [] };
      e.units.push(p.id);
      byHex.set(p.loc.hex, e);
    }
    standIns.set(t.id, stands);
    for (const h of [...byHex.keys()].sort()) {
      const e = byHex.get(h)!;
      out.push({ id: `${t.id}@${h}`, hexes: [h], owner: e.owner, units: e.units, value: 1 });
    }
  }
  return { targets: out, standIns };
}

/** Progress of a leaf from its observation. */
function leafProgress(vc: VictoryCondition, obs: VictoryObservation): number {
  if (obs.achieved) return 1;
  const m = metricOf(obs);
  if (!m) return 0;
  switch (vc.kind) {
    case 'exitVp': {
      const armour = metricOf(obs, 'exitedArmor');
      return Math.min(ratio(m.current, m.required), armour ? ratio(armour.current, armour.required) : 1);
    }
    case 'exitForce': {
      const leaders = metricOf(obs, 'exitedLeaders');
      return Math.min(ratio(m.current, m.required), leaders ? ratio(leaders.current, leaders.required) : 1);
    }
    case 'goodOrderVp': {
      const leaders = metricOf(obs, 'leaders');
      return Math.min(ratio(m.current, m.required), leaders ? ratio(leaders.current, leaders.required) : 1);
    }
    case 'noGoodOrderEnemyIn':
      return 1 / (1 + Math.max(0, m.current - (m.required ?? 0)));
    case 'afvLead':
      return clamp01(m.current / ((m.required ?? 0) + 1));
    case 'gunsEliminatedOrCaptured':
    case 'occupyGunHexes':
      // With no qualifying Gun (none known to this side) the predicate does not hold and nothing is done yet.
      return (m.required ?? 0) > 0 ? ratio(m.current, m.required) : 0;
    default:
      return ratio(m.current, m.required);
  }
}

/**
 * The veto data of a casualty or loss-ratio condition. `margin` is how safe the side is: for `cvpBelow`
 * `(limit - current) / limit`; for the loss ratios (limit = the enemy's losses) the smoothed
 * `(limit - current + 1) / (limit + 1)`, which is 1 at 0:0, falls with every loss and is 0 once the side has lost one
 * more than the enemy. Both are clamped to [0, 1].
 */
function vetoOf(vc: VictoryCondition, obs: VictoryObservation | null): NonNullable<Goal['veto']> {
  const m = metricOf(obs);
  const current = m?.current ?? 0;
  const limit = m?.required ?? 0;
  if (vc.kind === 'cvpBelow') return { current, limit, margin: limit > 0 ? clamp01((limit - current) / limit) : 0 };
  return { current, limit, margin: clamp01((limit - current + 1) / (limit + 1)) };
}

/**
 * Sets the targets, achievement and progress of a `clear` goal. The rules never count a "?" stand-in as a holder, so on
 * a redacted view an area defended only by concealed units reads as clear; counting each stand-in as a possible holder
 * (conservative) keeps such a goal open and its progress below 1.
 */
function applyClear(goal: Goal, vc: VictoryCondition, obs: VictoryObservation, env: QueryEnv): void {
  const { targets, standIns } = clearTargets(env, vc.side, obs);
  goal.targets = targets;
  const stands = [...standIns.values()].reduce((a, b) => a + b, 0);
  if (stands === 0) return;
  const m = metricOf(obs);
  if (!m) return;
  if (vc.kind === 'noGoodOrderEnemyIn') {
    goal.current = m.current + stands;
    goal.achieved = goal.achieved && goal.current <= (m.required ?? 0);
    goal.progress = 1 / (1 + Math.max(0, goal.current - (m.required ?? 0)));
  } else if (vc.kind === 'clearAreas') {
    const surelyClear = obs.targets.filter((t) => t.units.length === 0 && (standIns.get(t.id) ?? 0) === 0).length;
    goal.current = surelyClear;
    goal.achieved = goal.achieved && surelyClear >= (m.required ?? 0);
    goal.progress = goal.achieved ? 1 : ratio(surelyClear, m.required);
  }
}

/** The single most promising building of a `forcesInBuilding` condition: the most groups already there, then the lowest id. */
function bestBuilding(targets: VictoryTarget[]): VictoryTarget[] {
  const best = [...targets].sort((a, b) => b.value - a.value || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
  return best ? [best] : [];
}

function buildGoal(env: QueryEnv, vc: VictoryCondition, id: string): Goal {
  const obs = observe(env, vc, id);
  const verb: GoalVerb = obs || vc.kind === 'all' || vc.kind === 'any' ? (VERB_OF_KIND[vc.kind] ?? 'fallback') : 'fallback';
  const goal: Goal = {
    id,
    vcKind: vc.kind,
    verb,
    side: vc.side,
    achieved: obs?.achieved ?? false,
    immediate: obs?.timing.immediate ?? false,
    current: 0,
    required: null,
    progress: 0,
    targets: [],
    children: [],
  };
  if (vc.kind === 'all' || vc.kind === 'any') {
    goal.children = vc.of.map((c, i) => buildGoal(env, c, `${id}.${i}`));
    const done = goal.children.filter((c) => c.achieved).length;
    // A child corrected below the rules' reading (a "?" stand-in in a clear area) lowers the composite too.
    const fromChildren = vc.kind === 'all' ? goal.children.every((c) => c.achieved) : done > 0;
    goal.achieved = obs ? obs.achieved && fromChildren : fromChildren;
    goal.current = done;
    goal.required = vc.kind === 'all' ? goal.children.length : 1;
    const soft = goal.children.filter((c) => c.verb !== 'veto');
    const ps = (soft.length > 0 ? soft : goal.children).map((c) => c.progress);
    goal.progress = goal.achieved ? 1 : ps.length === 0 ? 0 : vc.kind === 'all' ? Math.min(...ps) : Math.max(...ps);
    return goal;
  }
  if (!obs) return goal; // custom: no observation adapter
  const m = metricOf(obs);
  goal.current = m?.current ?? 0;
  goal.required = m?.required ?? null;
  goal.targets = obs.targets;
  if (verb === 'veto') {
    const v = vetoOf(vc, obs);
    goal.veto = v;
    goal.current = v.current;
    goal.required = v.limit;
    goal.progress = v.margin;
    return goal;
  }
  goal.progress = leafProgress(vc, obs);
  if (verb === 'clear') {
    goal.area = [...new Set(obs.targets.flatMap((t) => t.hexes))].sort();
    applyClear(goal, vc, obs, env);
  }
  if (verb === 'together') goal.targets = bestBuilding(obs.targets);
  if ((vc.kind === 'gunsEliminatedOrCaptured' || vc.kind === 'occupyGunHexes') && metricOf(obs, 'qualifyingGuns')?.current === 0) goal.required = null;
  if (vc.kind === 'exitVp' || vc.kind === 'exitForce') {
    const { map } = statics(env);
    const t = obs.targets.find((x) => x.id === 'exit');
    goal.exit = {
      hexes: (t?.hexes ?? []).filter((h) => !!map.hex(h)),
      afvVpRequired: vc.kind === 'exitVp' ? (vc.afvVpAtLeast ?? 0) : 0,
      afvVpCurrent: vc.kind === 'exitVp' ? vehicleExitVp(env, vc.side) : 0,
    };
  }
  return goal;
}

function collectVetoes(g: Goal, out: Goal[]): void {
  if (g.verb === 'veto') out.push(g);
  for (const c of g.children) collectVetoes(c, out);
}

/** Goal tree of `side` on the (redacted) view of `env`; never throws (an unobservable condition becomes a `fallback`). */
export function buildGoalTree(env: QueryEnv, side: SideId): GoalTree {
  const roots: Goal[] = [];
  try {
    for (const [i, vc] of statics(env).scenario.victory.entries()) {
      if (vc.side !== side) continue;
      try {
        roots.push(buildGoal(env, vc, `${i}`));
      } catch {
        roots.push({
          id: `${i}`,
          vcKind: vc.kind,
          verb: 'fallback',
          side,
          achieved: false,
          immediate: false,
          current: 0,
          required: null,
          progress: 0,
          targets: [],
          children: [],
        });
      }
    }
  } catch {
    // no scenario statics: an empty tree
  }
  const vetoes: Goal[] = [];
  for (const r of roots) collectVetoes(r, vetoes);
  return { side, offensive: roots.length > 0, roots, vetoes };
}

/**
 * Picks the child of an OR with the lowest finite cost. A child of `prev` is kept unless the best one is cheaper by
 * more than `switchMargin`; with no finite cost at all the first child is taken.
 */
function pickChild(children: Goal[], cost: (g: Goal) => number, prev: ReadonlySet<string>, switchMargin: number): Goal | undefined {
  if (children.length <= 1) return children[0];
  const costs = children.map((c) => cost(c));
  let best = -1;
  for (const [i, c] of costs.entries()) {
    if (Number.isFinite(c) && (best < 0 || c < costs[best]!)) best = i;
  }
  if (best < 0) return children[0];
  const kept = children.findIndex((c) => prev.has(c.id));
  if (kept >= 0 && kept !== best && Number.isFinite(costs[kept]!) && !(costs[best]! < costs[kept]! * (1 - switchMargin))) return children[kept];
  return children[best];
}

/**
 * The branch to pursue. Over the roots (an OR) and every `any` the child with the lowest finite cost is taken (with
 * hysteresis against `prev`, the ids chosen last time); an `all` keeps every non-veto child. `leaves` are the
 * non-composite, non-veto, non-achieved goals under the chosen branches, `chosen` the ids of the chosen root and `any`
 * children. With `keepAchieved` (the defender reading the attacker's tree) the achieved leaves of `REVERSIBLE_VERBS` are
 * kept too: a goal the attacker has reached can still be undone (Control, presence, ...). Every other achieved leaf
 * (`exit`, `guns`, `killCvp`, `afv`, `losFp`, `fallback`) is dropped as ever.
 */
export function selectActive(
  tree: GoalTree,
  cost: (g: Goal) => number,
  prev: ReadonlySet<string>,
  switchMargin: number,
  keepAchieved = false,
): { chosen: string[]; leaves: Goal[] } {
  const chosen: string[] = [];
  const leaves: Goal[] = [];
  const walk = (g: Goal): void => {
    switch (g.verb) {
      case 'all':
        for (const c of g.children) if (c.verb !== 'veto') walk(c);
        return;
      case 'any': {
        const c = pickChild(g.children, cost, prev, switchMargin);
        if (c) {
          chosen.push(c.id);
          walk(c);
        }
        return;
      }
      case 'veto':
        return;
      default:
        if (!g.achieved || (keepAchieved && REVERSIBLE_VERBS.has(g.verb))) leaves.push(g);
    }
  };
  const root = pickChild(tree.roots, cost, prev, switchMargin);
  if (root) {
    chosen.push(root.id);
    walk(root);
  }
  return { chosen, leaves };
}
