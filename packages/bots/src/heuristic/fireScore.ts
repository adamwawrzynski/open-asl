/**
 * Fire scoring for the heuristic bot (M1 design 4.4).
 *
 * SCALES DIFFER: infantry fire scores `wFire` times an expected IFT severity in [0, 5]; ordnance scores `wFire` times
 * FP / (1 + distance) with no To Hit probability (see below). The two are not calibrated against each other; the
 * policy that compares them (Task 7) has to account for that.
 *
 * Path taken: the real IFT. Infantry fire (`fire`, `defFire`) is scored as `wFire` times the expected IFT result
 * severity over the 2d6 distribution, read from `statics(env).tables.ift` (weights: KIA 5, K 4, NMC/MC 3, PTC 1,
 * anything else 0; a null column, below the first, scores 0). The inputs come from the rules package itself:
 * `buildAttack` (with the Defensive First Fire mode and moving-stack details for `defFire`, so FFNAM/FFMO count),
 * `attackFp`, `iftColumn`, and the full `fire.drm` query (TEM of the target Location, LOS Hindrance, leadership,
 * FFNAM/FFMO, ...) without its secret contributions (`withoutSecrets`), plus each target's own `fire.unitDrm`.
 * The result is averaged over the targets. Choosing this over the documented fallback `FP / (1 + max(0, TEM))`
 * costs little: the engine already exposes every piece, and the expected severity per (column, DRM) is cached.
 *
 * Simplifications: cowering, ROF, breakdown and FPF are ignored. Firers whose Location has no clear LOS to the target
 * add nothing (as when the attack resolves). Targets the bot may attack only as Area Fire (concealed "?" stand-ins in
 * the redacted view) are scored at the halved Area Fire column. `buildAttack` never lists a "?" stand-in (its counter
 * kind is 'unknown', not personnel), so an attack with no target unit scores 0 unless the redacted view shows an enemy
 * "?" stand-in in the target Location: that is a concealed stack, scored as one target at the Area Fire column. A
 * Location holding only an unpossessed enemy SW (which `fireTargets` offers but nothing there can be affected) scores 0.
 *
 * Ordnance (`fire.ordnance`, `defFire.ordnance`) has a To Hit roll before any IFT effect, so it is approximated as
 * `wFire * weaponFp(weapon) / (1 + distance)`. A weapon whose `weaponFp` is 0 (a mortar, a LATW, a Gun without IFE)
 * uses its HE column on the IFT (`tables.gunColumn(def, 'ITT')`) as its FP instead, so such shots do not all score 0;
 * the To Hit probability is not modelled. The same approximation (FP of the first `decl.sw` weapon, or the
 * `buildAttack` FP, over 1 + distance) is used when computing the IFT path throws. Results are deterministic,
 * finite and >= 0.
 */
import type { Action, PieceId, QueryEnv, SideId } from '@asl/engine';
import {
  PHASE_FIRE_MODE,
  attackFp,
  buildAttack,
  firerLos,
  firstFireMode,
  firstFireTargets,
  firstFireView,
  hexOf,
  hexOfLoc,
  iftColumn,
  locOf,
  UNKNOWN_DEF_ID,
  moveState,
  movingInfo,
  ordnanceOf,
  partLoc,
  statics,
  weaponFp,
  withoutSecrets,
} from '@asl/rules';
import type { FireAttackCtx, FireDeclaration, FireMode, IftResult, LocId, OrdnanceShot, Tables } from '@asl/rules';
import type { HeuristicParams } from './params';

/** Probability of each 2d6 total, index = total. */
export const DR_PROB: readonly number[] = [0, 0, 1, 2, 3, 4, 5, 6, 5, 4, 3, 2, 1].map((n) => n / 36);

/** Mirrors `severity` in rules/src/sk1/fire.ts (KIA 5, K 4, NMC/MC 3, PTC 1); ignores the result's magnitude (`n`) by design. */
function severity(r: IftResult): number {
  switch (r.kind) {
    case 'KIA':
      return 5;
    case 'K':
      return 4;
    case 'NMC':
    case 'MC':
      return 3;
    case 'PTC':
      return 1;
    default:
      return 0;
  }
}

/** Expected severity per tables object, keyed by `column|drm`: the table never changes within a game. */
const CACHE = new WeakMap<Tables, Map<string, number>>();

/**
 * Expected severity (0..5) of an IFT attack on `column` (null: below the first column, 0) at final DRM `drm`,
 * averaged over the 2d6 distribution.
 */
export function expectedIftSeverity(env: QueryEnv, column: number | null, drm: number): number {
  if (column === null || !Number.isFinite(drm)) return 0;
  const tables = statics(env).tables;
  let cache = CACHE.get(tables);
  if (!cache) {
    cache = new Map();
    CACHE.set(tables, cache);
  }
  const key = `${column}|${drm}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let sum = 0;
  for (let dr = 2; dr <= 12; dr++) {
    let r: IftResult;
    try {
      r = tables.ift(column, dr + drm);
    } catch {
      r = { kind: 'none' };
    }
    sum += DR_PROB[dr]! * severity(r ?? { kind: 'none' });
  }
  cache.set(key, sum);
  return sum;
}

/** Hex distance between a piece and a target Location; Infinity when either is off the map. */
export function distanceTo(env: QueryEnv, piece: PieceId | undefined, target: LocId): number {
  const p = piece === undefined ? undefined : env.state.pieces[piece];
  const from = p ? hexOf(env.state, p) : null;
  if (from === null) return Infinity;
  const { map } = statics(env);
  const to = hexOfLoc(target);
  if (!map.hex(from) || !map.hex(to)) return Infinity;
  return map.distance(from, to);
}

/** The ordnance / fallback approximation: FP over 1 + range; never negative or NaN. */
function approx(fp: number, dist: number): number {
  if (!Number.isFinite(fp) || fp <= 0) return 0;
  return Number.isFinite(dist) ? fp / (1 + Math.max(0, dist)) : 0;
}

/** FP of an ordnance weapon for the approximation: its IFT FP, else its HE column vs an Infantry target; 0 if unknown. */
export function ordnanceFp(env: QueryEnv, weapon: PieceId): number {
  try {
    const fp = weaponFp(env, weapon);
    if (fp > 0) return fp;
    const piece = env.state.pieces[weapon];
    const def = piece ? ordnanceOf(env, piece) : null;
    return def ? (statics(env).tables.gunColumn(def, 'ITT') ?? 0) : 0;
  } catch {
    return 0;
  }
}

/** Whether the (redacted) view shows a "?" stand-in of the enemy in `loc`: a concealed stack the bot cannot identify. */
export function hasEnemyStandIn(env: QueryEnv, side: SideId, loc: LocId): boolean {
  return Object.values(env.state.pieces).some((p) => p.side !== side && p.defId === UNKNOWN_DEF_ID && p.loc.kind === 'hex' && locOf(env.state, p) === loc);
}

/** Attack context for an infantry fire declaration, as the rules would build it when resolving the action. */
export function attackFor(env: QueryEnv, side: SideId, type: string, decl: FireDeclaration): FireAttackCtx {
  if (type === 'defFire') {
    const mode: FireMode = firstFireMode(env, decl);
    const ms = moveState(env);
    const view = ms && ms.hex ? firstFireView(env, ms, decl.target) : null;
    if (view) return buildAttack(env, decl, mode, side, firstFireTargets(env, view), movingInfo(env, view));
    return buildAttack(env, decl, mode, side);
  }
  return buildAttack(env, decl, PHASE_FIRE_MODE[env.state.phase] ?? 'prep', side);
}

/**
 * Expected IFT severity (0..5) of an infantry fire declaration (`fire` or `defFire`), averaged over its targets. Unlike
 * `scoreFireAction` it does not catch: it throws where the IFT path cannot be worked out (exported for tests, which
 * use it to prove the IFT path, not the fallback, produces the scores).
 */
export function infantryFireSeverity(env: QueryEnv, side: SideId, type: 'fire' | 'defFire', decl: FireDeclaration): number {
  const whole = attackFor(env, side, type, decl);
  // No target unit: nothing to affect, unless a concealed stack ("?" stand-in) sits there.
  if (whole.targets.length === 0 && !hasEnemyStandIn(env, side, decl.target)) return 0;
  // Firers without a clear LOS add nothing (SK1 3.2): keep only the sighted Locations.
  const clear = new Map<LocId, boolean>();
  for (const part of whole.parts) {
    const loc = partLoc(env, part);
    if (!clear.has(loc)) clear.set(loc, firerLos(env, loc, decl).clear);
  }
  const attack: FireAttackCtx = { ...whole, parts: whole.parts.filter((p) => clear.get(partLoc(env, p)) === true) };
  if (attack.parts.length === 0) return 0;

  const column = iftColumn(env, attackFp(env, attack));
  if (column === null) return 0;
  const drm = withoutSecrets(env.explain('fire.drm', { attack }, 0)).value;
  const area = new Set(env.query('fire.areaTargets', { attack }, [] as PieceId[]));
  const areaColumn = area.size > 0 || attack.targets.length === 0 ? iftColumn(env, attackFp(env, { ...attack, vsConcealed: true })) : null;

  // Only a concealed stand-in there: one target attacked as Area Fire.
  if (attack.targets.length === 0) return expectedIftSeverity(env, areaColumn, drm);
  let sum = 0;
  for (const u of attack.targets) {
    const unitDrm = env.query('fire.unitDrm', { attack, unit: u }, 0);
    sum += expectedIftSeverity(env, area.has(u) ? areaColumn : column, drm + unitDrm);
  }
  return sum / attack.targets.length;
}

/** Fallback for a fire declaration whose IFT path threw: FP of its first SW (or the attack's FP) over 1 + range. */
function declApprox(env: QueryEnv, side: SideId, type: string, decl: FireDeclaration): number {
  const firstSw = decl.sw[0];
  let fp = 0;
  try {
    fp = firstSw !== undefined ? weaponFp(env, firstSw) : attackFp(env, attackFor(env, side, type, decl));
  } catch {
    fp = 0;
  }
  return approx(fp, distanceTo(env, firstSw ?? decl.units[0], decl.target));
}

/**
 * Score of a fire action for `side`: `p.wFire` times the expected hit severity (see the file header), or null when
 * `action` is not a fire action (`fire`, `defFire`, `fire.ordnance`, `defFire.ordnance`). Always finite and >= 0
 * for a non-negative `wFire`.
 */
export function scoreFireAction(env: QueryEnv, side: SideId, action: Action, p: HeuristicParams): number | null {
  let value: number;
  switch (action.type) {
    case 'fire':
    case 'defFire': {
      const decl = action.decl as FireDeclaration;
      try {
        value = infantryFireSeverity(env, side, action.type, decl);
      } catch {
        value = declApprox(env, side, action.type, decl);
      }
      break;
    }
    case 'fire.ordnance':
    case 'defFire.ordnance': {
      const shot = action.shot as OrdnanceShot;
      value = approx(ordnanceFp(env, shot.weapon), distanceTo(env, shot.weapon, shot.target));
      break;
    }
    default:
      return null;
  }
  const score = p.wFire * value;
  return Number.isFinite(score) && score > 0 ? score : 0;
}
