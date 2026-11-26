/**
 * Feature schema 2 of the imitation student (R5b: IMF-001, design D1, D2, D5). Schema 2 is a strict superset of schema 1
 * (`features.ts`, unchanged in values and order): the first 11 candidate and the first 47 context entries are the schema 1 ones, the
 * new entries are appended in the order of `CANDIDATE_FEATURE_NAMES_V2` / `CONTEXT_FEATURE_NAMES_V2`. Pure: no random numbers, no
 * clock, the view is never mutated, nothing observable is kept between calls (the memos live in `WeakMap`s keyed by the immutable view
 * object, as in `features.ts`, and only save work).
 *
 * The planner of Heuristic 2 is READ, never copied or changed (D2): `goalHexesFor` and `buildGoalTree` for the goal hexes,
 * `enemyStacks` / `buildThreatMap` for the threat, `expectedIftSeverity` / `iftColumn` for the fire severity, and the rules' own
 * `hex.tem`, `move.cost` and `hex.inPlay` queries for terrain and movement, with `DEFAULT_PARAMS2`.
 *
 * Path cost (the performance choice of D2). `findPath` costs one Dijkstra search per (stack, start hex). A move decision has up to
 * seven candidates (the six neighbours and the start hex) that each need the cost from one hex to the nearest goal hex, so a search per
 * candidate would multiply the cost. Instead ONE lazily advanced Dijkstra runs BACKWARDS from the goal hexes per (view, side, unit set):
 * `CostField`. It uses exactly the edge rules of `findPath` (the entered hex must be on the map, in play, not hold a visible enemy unless
 * it is a goal; the edge costs the largest `move.cost` of the units capped at one turn's MF plus `wPathExposure` times the threat of
 * the entered hex; MF is tracked along the chosen path for `turnsNeeded`), so its value for a hex equals the `cost` of
 * `findPath` from that hex up to floating point association (the sum is accumulated from the goal instead of from the start: differences
 * of the order 1e-15) and its turns equal `turnsNeeded` unless two paths of EXACTLY equal cost differ in MF (a tie that the threat
 * weights make rare: none on the real positions of the tests, one step in the synthetic views with cloned enemies, where the turns differ by
 * one between the two equally cheap paths). The test `IMF-001` compares it with `findPath` on every step of 60 positions. The field only
 * advances until the hex asked for is settled, so a query near the goals or near the start stays cheap, and the answer for a hex never
 * depends on which hexes were asked before.
 *
 * Group B (the state of the acting pieces) and the group C context entries (counts, distance, turns and victory progress) read the
 * view directly (`isPinned`, `isBroken`, `moveState`, the rules' `unit.mf` query, `observeVictory`); they need no planner.
 */
import { cubeToPixel } from '@asl/engine';
import type { Action, Engine, GameState, HexId, PieceId, QueryEnv, SideId } from '@asl/engine';
import { iftColumn, isBroken, isPinned, moveState, observeVictory, statics } from '@asl/rules';
import type { VictoryCondition, VictoryObservation } from '@asl/rules';
import { expectedIftSeverity } from '../heuristic/fireScore';
import { DEFAULT_PARAMS2 } from '../heuristic2/params';
import { hexDistance, goalHexesFor } from '../heuristic2/plan';
import { mfPerTurn } from '../heuristic2/path';
import { buildThreatMap, enemyStacks } from '../heuristic2/threat';
import type { EnemyStack, ThreatMap } from '../heuristic2/threat';
import { buildGoalTree } from '../heuristic2/vc';
import type { Goal } from '../heuristic2/vc';
import {
  CANDIDATE_FEATURE_NAMES,
  CONTEXT_FEATURE_NAMES,
  candidateFeatures,
  contextFeatures,
  enemyCounts,
  hexesOf,
  memoOf,
  namedPieces,
  positionOf,
} from './features';
import type { CandidateFeatures } from './features';

/** The version of the schema 2 lists; bumped whenever any of them changes. `FEATURE_SCHEMA` (schema 1) stays 1. */
export const FEATURE_SCHEMA_V2 = 2;

/** The cap of a path cost (and of `pathTurnsEnd`): an unreachable goal costs this much. */
export const PATH_COST_CAP = 99;

/** Group A: the path, threat, terrain and position of the end / target hex (see the specification IMF-001). */
const GROUP_A: readonly string[] = [
  'hasPath', 'pathCostEnd', 'pathCostDelta', 'pathTurnsEnd', 'goalReachable', 'stepCos',
  'targetThreat', 'targetFirers', 'targetTem', 'temDelta', 'fireSeverity', 'friendsOnTarget', 'enemiesAdjacent',
  'targetX', 'targetY', 'startX', 'startY',
];
/** Group B: the state of the acting pieces. */
const GROUP_B: readonly string[] = ['pinnedShare', 'brokenShare', 'leaderPresent', 'stackSize', 'mfLeft'];
/** Group C: the context additions. */
const GROUP_C: readonly string[] = ['nOwnMovable', 'nEnemyVisible', 'frontDist', 'turnsLeft', 'victoryFrac'];

/** The candidate numbers of schema 2: the 11 of schema 1, then groups A and B, in vector order. */
export const CANDIDATE_FEATURE_NAMES_V2: readonly string[] = Object.freeze([...CANDIDATE_FEATURE_NAMES, ...GROUP_A, ...GROUP_B]);

/** The context numbers of schema 2: the 47 of schema 1, then group C, in vector order. */
export const CONTEXT_FEATURE_NAMES_V2: readonly string[] = Object.freeze([...CONTEXT_FEATURE_NAMES, ...GROUP_C]);

const RANGE_AT = CANDIDATE_FEATURE_NAMES.indexOf('range');
const FIREPOWER_AT = CANDIDATE_FEATURE_NAMES.indexOf('firepower');

/** The cap of `frontDist`, and its value when no own and enemy piece are both in the view. */
const FRONT_DIST_CAP = 30;

/** Normal range assumed for a firer without a printed one (a gun, a vehicle): as `threat.ts` does for a vehicle. */
const DEFAULT_RANGE = 6;

/** The fire actions: `fire`, `defFire`, `reactionFire` and their `.ordnance` / `.pf` variants. */
const FIRE_TYPE = /^(defFire|fire|reactionFire)(\.|$)/;

// ---------------------------------------------------------------------------------------------------- goal hexes

/**
 * The goal hexes of `side` in the view of `env`: the sorted union of `goalHexesFor` (Heuristic 2 planner, `DEFAULT_PARAMS2`) over every
 * leaf of the goal tree of `side` that is neither achieved nor a veto. This is the planner's set before it picks a branch
 * (`selectActive` needs a per-stack path cost and a memory of the last choice, which a pure function of the view has not): the
 * nearest goal hex of any branch. Empty for a side without victory conditions (the defender). Exported for the tests.
 */
export function goalHexesOfSide(env: QueryEnv, side: SideId): HexId[] {
  const leaves: Goal[] = [];
  const walk = (g: Goal): void => {
    if (g.children.length > 0) g.children.forEach(walk);
    else if (g.verb !== 'veto' && g.verb !== 'all' && g.verb !== 'any' && !g.achieved) leaves.push(g);
  };
  buildGoalTree(env, side).roots.forEach(walk);
  return [...new Set(leaves.flatMap((l) => goalHexesFor(env, side, l, DEFAULT_PARAMS2)))].sort();
}

// ---------------------------------------------------------------------------------------------------- cost field

interface Entry {
  hex: HexId;
  cost: number;
}

const before = (x: Entry, y: Entry): boolean => x.cost < y.cost || (x.cost === y.cost && x.hex < y.hex);

/**
 * Binary min-heap on (cost, hex id), a verbatim copy of `Heap` in `heuristic2/path.ts` (not exported there): equal costs pop in hex id
 * order. If the tie-breaking of that `Heap` or the edge rules of `findPath` change, look here too (the `IMF-001` comparison with `findPath` is the guard).
 */
class MinHeap {
  private readonly a: Entry[] = [];

  push(e: Entry): void {
    const a = this.a;
    a.push(e);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!before(a[i]!, a[p]!)) break;
      [a[i], a[p]] = [a[p]!, a[i]!];
      i = p;
    }
  }

  pop(): Entry | undefined {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (top === undefined || last === undefined) return top;
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && before(a[l]!, a[m]!)) m = l;
        if (r < a.length && before(a[r]!, a[m]!)) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m]!, a[i]!];
        i = m;
      }
    }
    return top;
  }
}

/** What a path from a hex to the nearest goal hex costs. */
interface PathCost {
  reachable: boolean;
  cost: number;
  turns: number;
}

const NO_PATH: PathCost = { reachable: false, cost: PATH_COST_CAP, turns: PATH_COST_CAP };

/** The cost of the cheapest path of a unit set from any map hex to the nearest of the goal hexes (see the file comment). */
class CostField {
  private readonly map: ReturnType<typeof statics>['map'];
  private readonly perTurn: number;
  private readonly best = new Map<HexId, number>();
  private readonly mfAt = new Map<HexId, number>();
  private readonly done = new Set<HexId>();
  private readonly heap = new MinHeap();

  constructor(
    private readonly env: QueryEnv,
    private readonly units: readonly PieceId[],
    private readonly goals: ReadonlySet<HexId>,
    private readonly threat: ThreatMap,
    private readonly blocked: ReadonlySet<HexId>,
    private readonly wExposure: number,
    perTurn: number,
  ) {
    this.map = statics(env).map;
    this.perTurn = perTurn;
    for (const g of goals) {
      if (!this.map.hex(g)) continue;
      this.best.set(g, 0);
      this.mfAt.set(g, 0);
      this.heap.push({ hex: g, cost: 0 });
    }
  }

  /** MF of entering `to` from `from`: the largest `move.cost` of the units capped at one turn's MF; Infinity when a unit cannot (as `findPath`). */
  private edgeMf(from: HexId, to: HexId): number {
    let worst = 0;
    for (const u of this.units) {
      const c = this.env.query('move.cost', { unit: u, from, to, viaRoad: false }, Infinity);
      if (!Number.isFinite(c)) return Infinity;
      worst = Math.max(worst, c);
    }
    return Math.min(worst, this.perTurn);
  }

  /** Whether a path may enter `hex` (the entry conditions of `findPath`). */
  private enterable(hex: HexId): boolean {
    return !!this.map.hex(hex) && (!this.blocked.has(hex) || this.goals.has(hex)) && this.env.query('hex.inPlay', { hex }, true);
  }

  /** Settles the next hex of the backwards search; false when nothing is left. */
  private advance(): boolean {
    const e = this.heap.pop();
    if (e === undefined) return false;
    if (this.done.has(e.hex)) return true;
    this.done.add(e.hex);
    // A stack that cannot move at all gets nowhere (only a goal hex itself costs 0).
    if (this.perTurn <= 0 || !this.enterable(e.hex)) return true;
    const exposure = this.wExposure * this.threat.at(e.hex);
    for (const h of this.map.neighbors(e.hex)) {
      if (this.done.has(h) || !this.map.hex(h)) continue;
      const mf = this.edgeMf(h, e.hex);
      if (!Number.isFinite(mf)) continue;
      const cost = e.cost + mf + exposure;
      const old = this.best.get(h);
      // Equal costs keep the first label found, as in `findPath`.
      if (old === undefined || cost < old) {
        this.best.set(h, cost);
        this.mfAt.set(h, this.mfAt.get(e.hex)! + mf);
        this.heap.push({ hex: h, cost });
      }
    }
    return true;
  }

  /** The path cost from `hex` (a map hex); `NO_PATH` (cost and turns at the cap) when no goal can be reached. */
  at(hex: HexId): PathCost {
    if (this.units.length === 0 || !this.map.hex(hex)) return NO_PATH;
    while (!this.done.has(hex)) if (!this.advance()) return NO_PATH;
    const cost = this.best.get(hex)!;
    const mf = this.mfAt.get(hex)!;
    return { reachable: true, cost, turns: mf <= 0 ? 0 : Math.ceil(mf / this.perTurn) };
  }
}

// ---------------------------------------------------------------------------------------------------- per-view memo

interface SideMemo {
  enemies: EnemyStack[];
  threat: ThreatMap;
  blocked: Set<HexId>;
  goals?: { list: HexId[]; set: Set<HexId> };
  fields: Map<string, CostField>;
  friends?: Map<HexId, number>;
}

interface Extent {
  minX: number;
  minY: number;
  spanX: number;
  spanY: number;
}

interface ViewMemo2 {
  sides: Map<SideId, SideMemo>;
  tem: Map<HexId, number>;
  extent?: Extent;
  /** The rules' victory observations of the view; empty where the rules cannot observe a `custom` condition. */
  victory?: VictoryObservation[];
}

/** View -> engine -> memo of schema 2 (next to the schema 1 memo; same key rule, same purpose). */
const MEMO2 = new WeakMap<GameState, WeakMap<Engine, ViewMemo2>>();

function memo2Of(view: GameState, engine: Engine): ViewMemo2 {
  let byEngine = MEMO2.get(view);
  if (!byEngine) {
    byEngine = new WeakMap();
    MEMO2.set(view, byEngine);
  }
  let m = byEngine.get(engine);
  if (!m) {
    m = { sides: new Map(), tem: new Map() };
    byEngine.set(engine, m);
  }
  return m;
}

function sideMemoOf(m2: ViewMemo2, env: QueryEnv, side: SideId): SideMemo {
  let s = m2.sides.get(side);
  if (!s) {
    const enemies = enemyStacks(env, side, DEFAULT_PARAMS2);
    s = { enemies, threat: buildThreatMap(env, side, DEFAULT_PARAMS2, enemies), blocked: new Set(enemies.map((e) => e.hex)), fields: new Map() };
    m2.sides.set(side, s);
  }
  return s;
}

function goalsOf(s: SideMemo, env: QueryEnv, side: SideId): { list: HexId[]; set: Set<HexId> } {
  if (!s.goals) {
    const list = goalHexesOfSide(env, side);
    s.goals = { list, set: new Set(list) };
  }
  return s.goals;
}

/**
 * What a unit contributes to the cost of an edge (`move.cost` of the unit entering a hex): its counter definition and its tags, which is all
 * the movement queries read of a piece for an edge given by its two hexes; a vehicle keeps its identity (its entry cost reads its own state).
 */
function costSignature(env: QueryEnv, view: GameState, id: PieceId): string {
  const piece = view.pieces[id]!;
  if (statics(env).counters[piece.defId]?.kind === 'vehicle') return 'id:' + id;
  const tags = Object.entries(piece.tags).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return piece.defId + '|' + JSON.stringify(tags);
}

/**
 * The cost field of the unit set `units` for `side` in this view. An edge costs the largest `move.cost` over the units (capped at one
 * turn's MF), a maximum that repeating a unit of the same signature does not change, so unit sets with the same MF per turn and the same
 * SET of unit signatures have the same field and share one (a fire declaration names many subsets of the same few kinds of unit).
 */
function fieldOf(s: SideMemo, env: QueryEnv, view: GameState, side: SideId, units: readonly PieceId[]): CostField {
  const perTurn = mfPerTurn(env, [...units]);
  const key = perTurn + '#' + [...new Set(units.map((u) => costSignature(env, view, u)))].sort().join(';');
  let f = s.fields.get(key);
  if (!f) {
    f = new CostField(env, units, goalsOf(s, env, side).set, s.threat, s.blocked, DEFAULT_PARAMS2.wPathExposure, perTurn);
    s.fields.set(key, f);
  }
  return f;
}

/** How many cost fields the memo of `view` holds for `side` (a diagnostic of the tests: the sharing of fields between unit sets). */
export function costFieldCount(view: GameState, side: SideId, engine: Engine): number {
  return memo2Of(view, engine).sides.get(side)?.fields.size ?? 0;
}

/** Own pieces of `side` on each hex of the view (weapons lying on the ground excluded), the counterpart of `enemyCounts`. */
function friendCounts(s: SideMemo, env: QueryEnv, view: GameState, side: SideId): Map<HexId, number> {
  if (!s.friends) {
    const { counters } = statics(env);
    const out = new Map<HexId, number>();
    for (const p of Object.values(view.pieces)) {
      if (p.side !== side || p.loc.kind !== 'hex' || counters[p.defId]?.kind === 'sw') continue;
      out.set(p.loc.hex, (out.get(p.loc.hex) ?? 0) + 1);
    }
    s.friends = out;
  }
  return s.friends;
}

/** The terrain effects modifier of a hex, as the rules' `hex.tem` query gives it (the one the threat map uses). */
function temOf(m2: ViewMemo2, env: QueryEnv, hex: HexId): number {
  let t = m2.tem.get(hex);
  if (t === undefined) {
    const q = env.query('hex.tem', { hex }, 0);
    t = Number.isFinite(q) ? q : 0;
    m2.tem.set(hex, t);
  }
  return t;
}

/** Map coordinates of a hex: the Cartesian centre of the cube (unit hex size). */
const xyOf = (env: QueryEnv, hex: HexId): { x: number; y: number } => cubeToPixel(statics(env).map.hex(hex)!.cube, 1);

/** The bounding box of the map hexes in Cartesian coordinates; the coordinates of a hex are `(x - min) / span`, in [0, 1]. */
function extentOf(m2: ViewMemo2, env: QueryEnv): Extent {
  if (!m2.extent) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const h of statics(env).map.hexes()) {
      const { x, y } = cubeToPixel(h.cube, 1);
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    m2.extent = Number.isFinite(minX) ? { minX, minY, spanX: maxX - minX, spanY: maxY - minY } : { minX: 0, minY: 0, spanX: 0, spanY: 0 };
  }
  return m2.extent;
}

/** Whether a victory condition, or one nested in an `all` / `any`, is a `custom` one (the rules cannot observe it); as `features.ts`. */
const hasCustom = (vc: VictoryCondition): boolean => vc.kind === 'custom' || ((vc.kind === 'all' || vc.kind === 'any') && vc.of.some(hasCustom));

/** The victory observations of the view, as `objectiveHexes` of schema 1 reads them: a scenario with a `custom` condition has none. */
function observationsOf(m2: ViewMemo2, env: QueryEnv): VictoryObservation[] {
  if (!m2.victory) {
    try {
      m2.victory = observeVictory(env);
    } catch (e) {
      if (statics(env).scenario.victory.some(hasCustom)) m2.victory = [];
      else throw e;
    }
  }
  return m2.victory;
}

/** `current / required` of the first metric, in [0, 1]: nothing required counts as done, a hidden requirement as no progress (as the goal tree of Heuristic 2). */
function metricFraction(o: VictoryObservation): number | undefined {
  const m = o.metrics[0];
  if (!m) return undefined;
  if (m.required === null) return 0;
  if (m.required <= 0) return 1;
  const r = m.current / m.required;
  return Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0;
}

const unit01 = (v: number, min: number, span: number): number => (span > 0 ? Math.min(1, Math.max(0, (v - min) / span)) : 0);

// ---------------------------------------------------------------------------------------------------- features

/**
 * The pieces that move or fire as a stack for the path query: the acting pieces that are not weapons (a weapon held by a unit counts as
 * its holder), else the acting pieces themselves; the pieces the view lacks are dropped. Sorted, without repeats.
 */
function pathUnits(env: QueryEnv, view: GameState, acting: readonly string[]): PieceId[] {
  const { counters } = statics(env);
  const people = new Set<PieceId>();
  const all = new Set<PieceId>();
  for (const id of acting) {
    const piece = view.pieces[id];
    if (!piece) continue;
    all.add(id);
    const kind = counters[piece.defId]?.kind;
    if (kind === 'sw' || kind === 'gun') {
      if (piece.loc.kind === 'held' && view.pieces[piece.loc.by]) people.add(piece.loc.by);
    } else people.add(id);
  }
  return [...(people.size > 0 ? people : all)].sort();
}

/**
 * The features of the legal action `action` of `side` in `view`: the type index and the numbers of `CANDIDATE_FEATURE_NAMES_V2`, the
 * first 11 being exactly those of `candidateFeatures`. See the specification IMF-001 for the definition of every new entry and the
 * file comment for the planner use. Rulings where the specification leaves a choice:
 *  - the acting pieces are those of schema 1 (the named pieces, or the moving stack for a move action that names none); the START hex is the
 *    map hex of the first of them that is on the map (a held weapon: its holder's hex), the END hex is the end hex `to` of a step, else the
 *    target hex of schema 1; an action with a `placements` map has no single target hex (groups A target and path entries 0);
 *  - the goal hexes are `goalHexesOfSide`; the path units are `pathUnits`; the threat map and the TEM are those of `side` with `DEFAULT_PARAMS2`;
 *  - `pathTurnsEnd` is capped like the cost (`PATH_COST_CAP`); `pathCostDelta` is the difference of the capped costs;
 *  - `fireSeverity`: for a fire action, the firepower of schema 1 (`firepower` entry) at the distance of schema 1 (`range` entry) with
 *    the threat map's range rule (full firepower within the longest normal range of the named pieces, half within twice that, none beyond;
 *    DEFAULT_RANGE 6 for a firer without a printed range) against the TEM of the target hex;
 *  - the coordinates are `(x - min) / (max - min)` of the Cartesian centre of the hex over the bounding box of the map hexes.
 */
export function candidateFeaturesV2(view: GameState, action: Action, side: SideId, engine: Engine): CandidateFeatures {
  const base = candidateFeatures(view, action, side, engine);
  const m = memoOf(view, engine);
  const m2 = memo2Of(view, engine);
  const env = m.env;
  const { map, counters } = statics(env);
  const onMap = (h: HexId | undefined): h is HexId => h !== undefined && !!map.hex(h);

  const { ids, placed } = namedPieces(action);
  const { end, target } = hexesOf(action);
  let acting: readonly string[] = ids;
  if (acting.length === 0 && /^v?move\./.test(action.type)) acting = [...(moveState(env)?.units ?? [])];

  // The start hex: where the first acting piece on the map stands.
  let start: HexId | undefined;
  for (const id of acting) {
    const piece = view.pieces[id];
    const at = piece ? positionOf(view, piece) : undefined;
    if (onMap(at)) {
      start = at;
      break;
    }
  }
  // The end hex of a step, else the target hex (one hex; a setup has none).
  const hex = placed.length === 0 && onMap(target) ? target : undefined;
  const isStep = end !== undefined;

  const side2 = sideMemoOf(m2, env, side);
  // The pieces that move or fire as a stack for the path query and the state of the acting pieces (group B): see `pathUnits`.
  const mover = pathUnits(env, view, acting);

  // Group A, path.
  let hasPath = 0;
  let pathCostEnd = 0;
  let pathCostDelta = 0;
  let pathTurnsEnd = 0;
  let goalReachable = 0;
  let stepCos = 0;
  if (hex !== undefined && start !== undefined) {
    const goals = goalsOf(side2, env, side);
    if (goals.list.length > 0) {
      const field = fieldOf(side2, env, view, side, mover);
      const e = field.at(hex);
      const s = field.at(start);
      hasPath = 1;
      pathCostEnd = Math.min(PATH_COST_CAP, e.cost);
      pathCostDelta = Math.min(PATH_COST_CAP, s.cost) - pathCostEnd;
      pathTurnsEnd = Math.min(PATH_COST_CAP, e.turns);
      goalReachable = e.reachable ? 1 : 0;
      if (isStep && hex !== start) {
        let goal = goals.list[0]!;
        let gd = hexDistance(env, start, goal);
        for (const g of goals.list) {
          const d = hexDistance(env, start, g);
          if (d < gd) {
            goal = g;
            gd = d;
          }
        }
        const [a, b, c] = [xyOf(env, start), xyOf(env, hex), xyOf(env, goal)];
        const [ux, uy, vx, vy] = [b.x - a.x, b.y - a.y, c.x - a.x, c.y - a.y];
        const norm = Math.hypot(ux, uy) * Math.hypot(vx, vy);
        if (norm > 0) stepCos = Math.min(1, Math.max(-1, (ux * vx + uy * vy) / norm));
      }
    }
  }

  // Group A, target hex.
  let targetThreat = 0;
  let targetFirers = 0;
  let targetTem = 0;
  let temDelta = 0;
  let fireSeverity = 0;
  let friendsOnTarget = 0;
  let enemiesAdjacent = 0;
  let targetX = 0;
  let targetY = 0;
  if (hex !== undefined) {
    targetThreat = side2.threat.at(hex);
    targetFirers = side2.threat.sources(hex).length;
    targetTem = temOf(m2, env, hex);
    if (start !== undefined) temDelta = targetTem - temOf(m2, env, start);
    // Mirrors schema 1 `enemyOnTarget`: only counters of kind `sw` are excluded, so guns and wrecks count, and the acting stack itself
    // counts when the target hex is its own (a fire at its own hex, a step that ends where it stands).
    friendsOnTarget = friendCounts(side2, env, view, side).get(hex) ?? 0;
    const foes = enemyCounts(m, view, side);
    enemiesAdjacent = map
      .neighbors(hex)
      .filter((n) => !!map.hex(n))
      .reduce((sum, n) => sum + (foes.get(n) ?? 0), 0);
    const ext = extentOf(m2, env);
    const { x, y } = xyOf(env, hex);
    targetX = unit01(x, ext.minX, ext.spanX);
    targetY = unit01(y, ext.minY, ext.spanY);
    if (FIRE_TYPE.test(action.type)) {
      let normal = 0;
      for (const id of acting) {
        const d = view.pieces[id] ? counters[view.pieces[id]!.defId] : undefined;
        if (d && (d.kind === 'squad' || d.kind === 'hs' || d.kind === 'crew' || d.kind === 'sw')) normal = Math.max(normal, d.range);
      }
      if (normal <= 0) normal = DEFAULT_RANGE;
      const fp0 = base.numeric[FIREPOWER_AT]!;
      const dist = base.numeric[RANGE_AT]!;
      const fp = dist <= normal ? fp0 : dist <= 2 * normal ? fp0 / 2 : 0;
      fireSeverity = expectedIftSeverity(env, fp > 0 ? iftColumn(env, fp) : null, targetTem);
    }
  }
  let startX = 0;
  let startY = 0;
  if (start !== undefined) {
    const ext = extentOf(m2, env);
    const { x, y } = xyOf(env, start);
    startX = unit01(x, ext.minX, ext.spanX);
    startY = unit01(y, ext.minY, ext.spanY);
  }

  const groupA = [
    hasPath, pathCostEnd, pathCostDelta, pathTurnsEnd, goalReachable, stepCos,
    targetThreat, targetFirers, targetTem, temDelta, fireSeverity, friendsOnTarget, enemiesAdjacent,
    targetX, targetY, startX, startY,
  ];

  // Group B: the acting pieces as the path query sees them (`mover`).
  let pinned = 0;
  let broken = 0;
  let leader = 0;
  for (const id of mover) {
    const piece = view.pieces[id]!;
    if (isPinned(piece)) pinned++;
    if (isBroken(piece)) broken++;
    if (counters[piece.defId]?.kind === 'leader') leader = 1;
  }
  const stackSize = start === undefined ? 0 : (friendCounts(side2, env, view, side).get(start) ?? 0);
  // mfLeft: the most restricted of the moving stack's units that can still move, `unit.mf` of the rules minus what `moveState` records as
  // spent; only for an action that names a piece of the moving stack (a move action naming none takes the stack, as in schema 1).
  let mfLeft = 0;
  const ms = moveState(env);
  if (ms && acting.some((id) => ms.units.includes(id))) {
    const left = ms.units
      .filter((u) => !!view.pieces[u] && !(ms.stopped ?? []).includes(u))
      .map((u) => env.query('unit.mf', { unit: u, stack: ms.units, doubleTime: ms.doubleTime }, 0) - (ms.spent[u] ?? 0));
    if (left.length > 0) mfLeft = Math.max(0, Math.min(...left));
  }
  const groupB = [
    mover.length > 0 ? pinned / mover.length : 0,
    mover.length > 0 ? broken / mover.length : 0,
    leader,
    stackSize,
    Number.isFinite(mfLeft) ? mfLeft : 0,
  ];
  return { typeIndex: base.typeIndex, numeric: [...base.numeric, ...groupA, ...groupB] };
}

/**
 * The context of the decision of `side` in `view` for schema 2: the 47 entries of `contextFeatures`, then group C. Rulings where the
 * specification leaves a choice:
 *  - "pieces" are the pieces standing on a map hex, weapons (kind `sw`) excluded as in `enemyCounts` of schema 1 (a weapon is carried or
 *    left behind, it neither moves nor holds a line); a piece held by another, or offboard, is not on the map;
 *  - `frontDist` is 30 also when `side` has no piece on the map;
 *  - `victoryFrac` walks the observations of `side` including those nested in `all` / `any`, takes the first metric of each that has one,
 *    and counts `current / required` as the goal tree of Heuristic 2 does: a requirement of 0 or less is done (1), a hidden one is 0.
 */
export function contextFeaturesV2(view: GameState, side: SideId, engine: Engine): number[] {
  const m = memoOf(view, engine);
  const m2 = memo2Of(view, engine);
  const env = m.env;
  const { map, counters, scenario } = statics(env);

  let nOwnMovable = 0;
  let nEnemyVisible = 0;
  const ownHexes = new Set<HexId>();
  const enemyHexes = new Set<HexId>();
  for (const p of Object.values(view.pieces)) {
    if (p.loc.kind !== 'hex' || !map.hex(p.loc.hex) || counters[p.defId]?.kind === 'sw') continue;
    if (p.side === side) {
      ownHexes.add(p.loc.hex);
      if (!isPinned(p) && !isBroken(p)) nOwnMovable++;
    } else {
      enemyHexes.add(p.loc.hex);
      nEnemyVisible++;
    }
  }
  let frontDist = FRONT_DIST_CAP;
  for (const a of ownHexes) for (const b of enemyHexes) frontDist = Math.min(frontDist, hexDistance(env, a, b));

  const turnsLeft = Math.max(0, scenario.turns - view.turn);

  const ratios: number[] = [];
  const walk = (o: VictoryObservation): void => {
    const r = o.side === side ? metricFraction(o) : undefined;
    if (r !== undefined) ratios.push(r);
    o.children.forEach(walk);
  };
  observationsOf(m2, env).forEach(walk);
  const victoryFrac = ratios.length > 0 ? ratios.reduce((s, x) => s + x, 0) / ratios.length : 0;

  return [...contextFeatures(view, side, engine), nOwnMovable, nEnemyVisible, frontDist, turnsLeft, victoryFrac];
}
