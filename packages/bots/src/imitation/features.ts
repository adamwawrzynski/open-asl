/**
 * The action vocabulary and the features of the imitation experiment (R5: IMD-002, design D6). A decision is described by one
 * context vector (the position, the acting side, the phase and the kind of the decision) and one candidate vector per legal action
 * (its type index and a numeric vector). Pure: no random numbers, no clock, nothing observable kept between calls, the view and
 * the action are never mutated. (A per-view memo of the objective hexes and enemy counts lives in a `WeakMap` keyed by the view
 * object, which the engine treats as immutable; it only saves work and never changes a result.)
 *
 * FEATURE_SCHEMA 1 — the lists below are the schema. Any change of any list bumps `FEATURE_SCHEMA`; the dataset manifest (IMD-004)
 * and the model (IMP-002) carry it and refuse a mismatch.
 *
 * ACTION_TYPES (65 entries: index 0 is "other", then the 64 types in alphabetical order). Derived by a STATIC walk, never from
 * recorded games: for each of the 14 `SEARCH_SCENARIOS` build the engine (`newGame(...).engine`, no game is played) and collect
 * `engine.ruleset.actions` (the registry of `ActionDef`s, key = the action `type`); the union of the 14 registries, sorted. The
 * rulesets differ per scenario (`asl-sk1`: 36 types, `asl-sk2`: 41-42, `asl-sk3`: 60-62); the union is 64. The test
 * `imitation-features.test.ts` repeats the walk and fails when the registry and this constant differ.
 *
 * DECISION_KINDS (11 entries: the 10 kinds, alphabetical, then "other"). Derived by the same static walk: the union over the 14
 * registries of every `decisionKinds` entry of every `ActionDef` and of the key of every `autoResolvers` entry (decision kinds
 * a rule answers or answers for the player). The count is 10, not the 12 the change text expects: no rule registered in the 14
 * scenarios answers more kinds. `phase` is the kind of every ordinary phase decision; the others are `firstFire`,
 * `rofResidual`, `ccHex`, `ccArrange`, `ccDeclare`, `setup`, `offboardSetup`, `acqChoice`, `motionFacing`.
 *
 * Context (47 numbers, `CONTEXT_FEATURE_NAMES`): the 25 `VALUE_FEATURE_NAMES` of R4 UNCHANGED (attacker point of view, independent
 * of `side`), `sideIsScenarioAttacker` (1 when `side` is `scenarioAttacker`), a one-hot of `view.phase` over `PHASES`
 * (`phase:RPh` ... `phase:setup`, `phase:other`) and a one-hot of the kind of the LAST decision of the view (`kind:<kind>`,
 * `kind:other`; no decision gives "other").
 *
 * Candidate numeric (11 numbers, `CANDIDATE_FEATURE_NAMES`), for an action of `side`:
 *  - nUnits, nSupportWeapons: the pieces the action names (every string with a "." in its fields, and the keys of `placements`)
 *    that the view contains, by counter definition: `sw` and `gun` definitions count as support weapons, all others as units;
 *    a move action that names none (`move.step`, `move.end`, `vmove.*`) takes the units of the moving stack from the view.
 *  - isEndPhase: 1 for `endPhase`.
 *  - hasTargetHex: 1 when the action has a target hex that is on the map: the end hex of a step (`to`, as a hex), else `hex`,
 *    `decl.target`, `shot.target`, `target`; for `placements` the mean over the placed hexes.
 *  - targetObjDist: the hex distance from the target hex to the nearest target hex of the victory conditions of `side` (0 when
 *    the side has none or the action has no target hex).
 *  - unitObjDist: the same distance for the acting pieces before the action (mean over those with a position on the map;
 *    a held weapon takes its holder's position).
 *  - progress: unitObjDist - targetObjDist for a step (an action with an end hex `to`), else 0.
 *  - enemyOnTarget: pieces of the other side on the target hex (weapons lying there excluded).
 *  - firepower: summed FP of the named pieces from the counter definitions (squads, half-squads, crews and SW: `fp`; guns: `ife`;
 *    vehicles: the MA's `ife` plus the machine guns; leaders 0).
 *  - range: the smallest hex distance from a named piece on the map to the target hex.
 *  - unknownPiece: 1 when the action names a piece that is not in the view (then that piece contributes nothing: the piece
 *    dependent numbers nUnits, nSupportWeapons, unitObjDist, progress, firepower and range are 0 for an action that names only
 *    unknown pieces).
 */
import { moveState, statics, observeVictory } from '@asl/rules';
import type { CounterDef, VictoryObservation, VictoryCondition } from '@asl/rules';
import { hexOfLoc } from '@asl/rules';
import type { Action, Engine, GameState, HexId, Piece, QueryEnv, SideId } from '@asl/engine';
import { hexDistance } from '../heuristic2/plan';
import { VALUE_FEATURE_NAMES, scenarioAttacker, valueFeatures } from '../search/value';

/** The version of every list of this file; bumped whenever any of them changes. */
export const FEATURE_SCHEMA = 1;

/** Index 0 is reserved for "other" (any type not listed); then the 64 registered types, alphabetical (see the file comment for the derivation). */
export const ACTION_TYPES: readonly string[] = Object.freeze([
  'other',
  'acq.choose', 'advance', 'cc.arranged', 'cc.chooseHex', 'cc.declare', 'concede', 'defFire', 'defFire.ordnance', 'defFire.pf',
  'defMotion', 'defMotion.done', 'defMotion.turn', 'defMotion.turret', 'defPass', 'defRofDecline', 'defSmoke', 'endPhase', 'fire',
  'fire.ordnance', 'fire.pf', 'gun.changeCa', 'move.cancel', 'move.drop', 'move.end', 'move.exit', 'move.manhandle', 'move.placeDc',
  'move.recover', 'move.smoke', 'move.start', 'move.step', 'move.stopUnits', 'rally.dmKeep', 'rally.dmRemove', 'rally.rally',
  'rally.rallyAll', 'rally.recover', 'rally.repair', 'rally.selfRally', 'rally.transfer', 'reactionFire', 'rout', 'rout.stay',
  'rout.step', 'rout.stop', 'setup.deploy', 'setup.offboard', 'setup.place', 'ssr.oba', 'stack.leaderOn', 'sw.destroy',
  'vehicle.face', 'vehicle.repair', 'vmove.bff', 'vmove.bffMg', 'vmove.ce', 'vmove.delay', 'vmove.end', 'vmove.smoke',
  'vmove.start', 'vmove.stop', 'vmove.turn', 'vmove.turret', 'vmove.wreck',
]);

/** The game phases of the context one-hot, then "other" (the setup pseudo-phase is `setup`). */
export const PHASES: readonly string[] = Object.freeze(['RPh', 'PFPh', 'MPh', 'DFPh', 'AFPh', 'RtPh', 'APh', 'CCPh', 'setup', 'other']);

/** The decision kinds of the 14 search scenarios, alphabetical, then "other" (see the file comment for the derivation). */
export const DECISION_KINDS: readonly string[] = Object.freeze([
  'acqChoice', 'ccArrange', 'ccDeclare', 'ccHex', 'firstFire', 'motionFacing', 'offboardSetup', 'phase', 'rofResidual', 'setup', 'other',
]);

/** The candidate numbers, in vector order (see the file comment). */
export const CANDIDATE_FEATURE_NAMES: readonly string[] = Object.freeze([
  'nUnits', 'nSupportWeapons', 'isEndPhase', 'hasTargetHex', 'targetObjDist', 'unitObjDist', 'progress', 'enemyOnTarget',
  'firepower', 'range', 'unknownPiece',
]);

/** The context numbers, in vector order (see the file comment). */
export const CONTEXT_FEATURE_NAMES: readonly string[] = Object.freeze([
  ...VALUE_FEATURE_NAMES,
  'sideIsScenarioAttacker',
  ...PHASES.map((p) => 'phase:' + p),
  ...DECISION_KINDS.map((k) => 'kind:' + k),
]);

const TYPE_INDEX: ReadonlyMap<string, number> = new Map(ACTION_TYPES.map((t, i) => [t, i]));

/** The features of one candidate action. */
export interface CandidateFeatures {
  /** Index into `ACTION_TYPES`; 0 for a type that is not listed. */
  typeIndex: number;
  /** In the order of `CANDIDATE_FEATURE_NAMES`, all finite. */
  numeric: number[];
}

// ---------------------------------------------------------------------------------------------------- per-view memo

export interface ViewMemo {
  env: QueryEnv;
  objectives: Map<SideId, HexId[]>;
  enemies: Map<SideId, Map<HexId, number>>;
}

/** View -> engine -> memo. Views are immutable by convention; the memo only saves work. */
const MEMO = new WeakMap<GameState, WeakMap<Engine, ViewMemo>>();

export function memoOf(view: GameState, engine: Engine): ViewMemo {
  let byEngine = MEMO.get(view);
  if (!byEngine) {
    byEngine = new WeakMap();
    MEMO.set(view, byEngine);
  }
  let m = byEngine.get(engine);
  if (!m) {
    m = { env: engine.env(view), objectives: new Map(), enemies: new Map() };
    byEngine.set(engine, m);
  }
  return m;
}

/** Whether a victory condition, or one nested in an `all` / `any`, is a `custom` one (the rules cannot observe it). */
const hasCustom = (vc: VictoryCondition): boolean => vc.kind === 'custom' || ((vc.kind === 'all' || vc.kind === 'any') && vc.of.some(hasCustom));

/**
 * The hexes among the targets of the victory conditions of `side` (composite conditions included), sorted, on the map or offboard.
 * Same rule as the approach term of `evaluate`; a scenario with a `custom` condition, which the rules cannot observe, has none.
 */
function objectiveHexes(m: ViewMemo, side: SideId): HexId[] {
  const hit = m.objectives.get(side);
  if (hit) return hit;
  const { map, scenario } = statics(m.env);
  let observations: VictoryObservation[];
  try {
    observations = observeVictory(m.env);
  } catch (e) {
    if (scenario.victory.some(hasCustom)) observations = [];
    else throw e;
  }
  const out = new Set<HexId>();
  const walk = (o: VictoryObservation): void => {
    if (o.side === side) for (const t of o.targets) for (const h of t.hexes) if (map.hex(h) ?? map.offboardHex(h)) out.add(h);
    for (const c of o.children) walk(c);
  };
  for (const o of observations) walk(o);
  const sorted = [...out].sort();
  m.objectives.set(side, sorted);
  return sorted;
}

/** Pieces of the sides other than `side` standing on each hex of the view (weapons lying on the ground excluded). */
export function enemyCounts(m: ViewMemo, view: GameState, side: SideId): Map<HexId, number> {
  const hit = m.enemies.get(side);
  if (hit) return hit;
  const { counters } = statics(m.env);
  const out = new Map<HexId, number>();
  for (const p of Object.values(view.pieces)) {
    if (p.side === side || p.loc.kind !== 'hex' || counters[p.defId]?.kind === 'sw') continue;
    out.set(p.loc.hex, (out.get(p.loc.hex) ?? 0) + 1);
  }
  m.enemies.set(side, out);
  return out;
}

// ---------------------------------------------------------------------------------------------------- action reading

const SKIP_KEYS: ReadonlySet<string> = new Set(['type', 'side', 'decisionId']);

/**
 * The ids of the pieces an action names, in order of appearance without repeats: every string value that contains a "." (a piece id
 * is `side.group.n.counter.k[.sw]`; hexes, locations and flags never contain one) and the keys of `placements`; plus the hexes
 * of `placements`.
 */
export function namedPieces(action: Action): { ids: string[]; placed: string[] } {
  const ids = new Set<string>();
  const placed: string[] = [];
  const walk = (v: unknown, key: string | null): void => {
    if (typeof v === 'string') {
      if (v.includes('.')) ids.add(v);
    } else if (Array.isArray(v)) {
      for (const x of v) walk(x, key);
    } else if (v !== null && typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (key === null && SKIP_KEYS.has(k)) continue;
        if (key === 'placements') {
          ids.add(k);
          if (typeof x === 'string') placed.push(x);
        } else walk(x, k);
      }
    }
  };
  walk(action, null);
  return { ids: [...ids], placed };
}

const hexString = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 && !v.includes('.') ? hexOfLoc(v) : undefined);
const recordOf = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** The end hex of a step (`to`) and the target hex (the end hex, else `hex`, `decl.target`, `shot.target`, `target`, the first smoke throw). */
export function hexesOf(action: Action): { end: string | undefined; target: string | undefined } {
  const end = hexString(action['to']);
  const throws = Array.isArray(action['throws']) ? recordOf((action['throws'] as unknown[])[0]) : undefined;
  const target =
    end ?? hexString(action['hex']) ?? hexString(recordOf(action['decl'])?.['target']) ?? hexString(recordOf(action['shot'])?.['target']) ?? hexString(action['target']) ?? hexString(throws?.['target']);
  return { end, target };
}

/** The hex a piece stands in (a held piece: its holder's, up to four holders deep), or undefined when it is off the map. */
export function positionOf(view: GameState, piece: Piece): HexId | undefined {
  let p: Piece | undefined = piece;
  for (let i = 0; i < 5 && p; i++) {
    const loc: Piece['loc'] = p.loc;
    if (loc.kind === 'hex') return loc.hex;
    if (loc.kind === 'offboard') return loc.hex;
    if (loc.kind !== 'held') return undefined;
    p = view.pieces[loc.by];
  }
  return undefined;
}

/** The firepower of a counter definition (see the file comment). */
export function firepowerOf(def: CounterDef): number {
  switch (def.kind) {
    case 'squad':
    case 'hs':
    case 'crew':
    case 'sw':
      return def.fp;
    case 'gun':
      return def.ife ?? 0;
    case 'vehicle':
      return (def.ma?.ife ?? 0) + (def.mg.bmg ?? 0) + (def.mg.cmg ?? 0) + (def.mg.aamg ?? 0) + (def.mg.rmg ?? 0);
    default:
      return 0;
  }
}

/** Distance (hexes) from `hex` to the nearest of `targets`; undefined when there is none or none is known. */
function nearest(env: QueryEnv, hex: HexId, targets: readonly HexId[]): number | undefined {
  let d = Infinity;
  for (const t of targets) d = Math.min(d, hexDistance(env, hex, t));
  return Number.isFinite(d) ? d : undefined;
}

const mean = (xs: number[]): number => xs.reduce((s, x) => s + x, 0) / xs.length;

// ---------------------------------------------------------------------------------------------------- features

/**
 * The features of the legal action `action` of `side` in `view` (the redacted view `side` sees): the type index and the numbers of
 * `CANDIDATE_FEATURE_NAMES`. A piece the action names that the view lacks gives `unknownPiece` 1 and contributes nothing.
 */
export function candidateFeatures(view: GameState, action: Action, side: SideId, engine: Engine): CandidateFeatures {
  const m = memoOf(view, engine);
  const env = m.env;
  const { map, counters } = statics(env);
  const onMap = (h: HexId | undefined): h is HexId => h !== undefined && !!(map.hex(h) ?? map.offboardHex(h));
  const objectives = objectiveHexes(m, side);

  const { ids, placed } = namedPieces(action);
  const { end, target } = hexesOf(action);
  let acting = ids;
  if (acting.length === 0 && /^v?move\./.test(action.type)) acting = [...(moveState(env)?.units ?? [])];

  let units = 0;
  let sws = 0;
  let firepower = 0;
  let unknown = 0;
  const positions: HexId[] = [];
  for (const id of acting) {
    const piece = view.pieces[id];
    if (!piece) {
      unknown = 1;
      continue;
    }
    const def = counters[piece.defId];
    if (def?.kind === 'sw' || def?.kind === 'gun') sws++;
    else units++;
    if (def) firepower += firepowerOf(def);
    const at = positionOf(view, piece);
    if (onMap(at)) positions.push(at);
  }

  // The target hex: one hex, or (a setup) the placed hexes.
  const targetHexes = placed.length > 0 ? placed.filter(onMap) : onMap(target) ? [target] : [];
  const hasTarget = targetHexes.length > 0;
  const targetDists = hasTarget ? targetHexes.map((h) => nearest(env, h, objectives)).filter((d): d is number => d !== undefined) : [];
  const targetObjDist = targetDists.length > 0 ? mean(targetDists) : 0;

  const beforeDists = positions.map((h) => nearest(env, h, objectives)).filter((d): d is number => d !== undefined);
  const unitObjDist = beforeDists.length > 0 ? mean(beforeDists) : 0;

  // A step has progress; it needs both ends: the acting pieces on the map and the end hex on the map with an objective.
  const progress = onMap(end) && placed.length === 0 && beforeDists.length > 0 && targetDists.length > 0 ? unitObjDist - targetObjDist : 0;

  const hex = onMap(target) && placed.length === 0 ? target : undefined;
  const enemyOnTarget = hex === undefined ? 0 : (enemyCounts(m, view, side).get(hex) ?? 0);
  let range = 0;
  if (hex !== undefined && positions.length > 0) {
    const ds = positions.map((p) => hexDistance(env, p, hex)).filter((d) => Number.isFinite(d));
    if (ds.length > 0) range = Math.min(...ds);
  }

  return {
    typeIndex: TYPE_INDEX.get(action.type) ?? 0,
    numeric: [units, sws, action.type === 'endPhase' ? 1 : 0, hasTarget ? 1 : 0, targetObjDist, unitObjDist, progress, enemyOnTarget, firepower, range, unknown],
  };
}

/**
 * The context of the decision of `side` in `view`: the R4 `valueFeatures` (unchanged, attacker point of view), the
 * `sideIsScenarioAttacker` flag, the phase one-hot and the decision-kind one-hot, in the order of `CONTEXT_FEATURE_NAMES`.
 */
export function contextFeatures(view: GameState, side: SideId, engine: Engine): number[] {
  const m = memoOf(view, engine);
  const { scenario } = statics(m.env);
  const phase = PHASES.indexOf(view.phase);
  const kind = view.decisions.length > 0 ? DECISION_KINDS.indexOf(view.decisions[view.decisions.length - 1]!.kind) : -1;
  return [
    ...valueFeatures(view, side, engine),
    scenarioAttacker(scenario) === side ? 1 : 0,
    ...PHASES.map((_, i) => (i === (phase < 0 ? PHASES.length - 1 : phase) ? 1 : 0)),
    ...DECISION_KINDS.map((_, i) => (i === (kind < 0 ? DECISION_KINDS.length - 1 : kind) ? 1 : 0)),
  ];
}
