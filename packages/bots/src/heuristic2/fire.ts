/**
 * Fire policy of Heuristic 2: suppress, don't annihilate (diagnosis §5). A fire is worth what it does to the plan:
 * the expected outcome per target unit (eliminated, broken, pinned) weighted by how much the target matters to the
 * turn plan (a blocker of a MANEUVER path, a holder of a goal hex, its casualty VP where kills count), less the
 * movement a non-fire-base stack gives up by prep firing. Fire below `fireEndBelow` is not taken, so the phase ends
 * instead of spending every firer on low-value shots.
 *
 * Only the redacted view is read; a "?" stand-in counts with `pStandInMorale` (and as an Area Fire target, as in R1).
 * Only `fire`, `defFire`, `fire.ordnance` and `defFire.ordnance` are scored: every other action (`fire.pf`,
 * `fire.kindle`, `fire.extinguish`, `entrench.attempt`, ...) is never chosen here.
 */
import type { Action, HexId, Piece, PieceId, QueryEnv, SideId } from '@asl/engine';
import {
  PHASE_FIRE_MODE,
  UNKNOWN_DEF_ID,
  attackFp,
  enemyVehicleAt,
  firerLos,
  hexOfLoc,
  iftColumn,
  inMelee,
  isBroken,
  isCe,
  isPinned,
  isVehicleDef,
  isWreck,
  locOf,
  otExposedParts,
  partLoc,
  personnelAt,
  shotContext,
  statics,
  toHitNumber,
  withoutSecrets,
} from '@asl/rules';
import type { FireAttackCtx, FireDeclaration, IftResult, LocId, OrdnanceShot, Tables } from '@asl/rules';
import { DR_PROB, attackFor, hasEnemyStandIn, ordnanceFp } from '../heuristic/fireScore';
import type { H2Context } from './context';
import type { Heuristic2Params } from './params';
import { hexDistance } from './plan';
import type { TurnPlan } from './plan';

/** Mean outcome per target unit of one attack; each in [0, 1] and `elim + brk ≤ 1`. */
export interface Outcome {
  elim: number;
  brk: number;
  pin: number;
}

const NONE: Outcome = Object.freeze({ elim: 0, brk: 0, pin: 0 });

/**
 * Throws this module swallowed (a rules regression would otherwise only show as fire that is never chosen):
 * `outcomeThrows` counts infantry attacks whose IFT path threw in `scoreFire2` (scored as no outcome). Reset it in tests.
 * Test / diagnostic-only shared state (module-level, mutable, shared by every session): never read by the bot's decisions.
 */
export const fireDiagnostics = { outcomeThrows: 0 };

/** P(2d6 + n > morale): a Morale Check with modifier `n` fails. */
function pFail(n: number, morale: number): number {
  let s = 0;
  for (let dr = 2; dr <= 12; dr++) if (dr + n > morale) s += DR_PROB[dr]!;
  return s;
}

/** P(2d6 ≤ th). */
function pAtMost(th: number): number {
  let s = 0;
  for (let dr = 2; dr <= Math.min(12, th); dr++) s += DR_PROB[dr]!;
  return s;
}

/** Outcome per tables object, keyed by `column|drm|morale`: the table never changes within a game. */
const CACHE = new WeakMap<Tables, Map<string, Outcome>>();

/**
 * Outcome of an IFT attack on `column` (null: below the first column, nothing) at final DRM `drm` on one unit of
 * morale `morale`, over the 2d6 distribution: KIA eliminates; K eliminates half the time and the other half is a
 * Morale Check with its modifier; MC / NMC breaks on 2d6 + n > morale; PTC pins on 2d6 > morale.
 */
export function iftOutcome(env: QueryEnv, column: number | null, drm: number, morale: number): Outcome {
  if (column === null || !Number.isFinite(drm) || !Number.isFinite(morale)) return NONE;
  const tables = statics(env).tables;
  let cache = CACHE.get(tables);
  if (!cache) {
    cache = new Map();
    CACHE.set(tables, cache);
  }
  const key = `${column}|${drm}|${morale}`;
  const hit = cache.get(key);
  if (hit) return hit;
  let elim = 0;
  let brk = 0;
  let pin = 0;
  for (let dr = 2; dr <= 12; dr++) {
    const pr = DR_PROB[dr]!;
    let r: IftResult;
    try {
      r = tables.ift(column, dr + drm) ?? { kind: 'none' };
    } catch {
      r = { kind: 'none' };
    }
    switch (r.kind) {
      case 'KIA':
        elim += pr;
        break;
      case 'K':
        elim += pr / 2;
        brk += (pr / 2) * pFail(r.n ?? 0, morale);
        break;
      case 'MC':
      case 'NMC':
        brk += pr * pFail(r.n ?? 0, morale);
        break;
      case 'PTC':
        pin += pr * pFail(0, morale);
        break;
      default:
        break;
    }
  }
  const out: Outcome = Object.freeze({ elim, brk, pin });
  cache.set(key, out);
  return out;
}

/** The morale a unit is checked against: the counter's (broken side when broken), `pStandInMorale` for a stand-in. */
function moraleOf(env: QueryEnv, piece: Piece | undefined, p: Heuristic2Params): number {
  if (!piece || piece.defId === UNKNOWN_DEF_ID) return p.pStandInMorale;
  const d = statics(env).counters[piece.defId] as { morale?: number; brokenMorale?: number } | undefined;
  if (!d || typeof d.morale !== 'number') return p.pStandInMorale;
  return isBroken(piece) && typeof d.brokenMorale === 'number' ? d.brokenMorale : d.morale;
}

const mean = (os: Outcome[]): Outcome => {
  if (os.length === 0) return NONE;
  const s = os.reduce((a, o) => ({ elim: a.elim + o.elim, brk: a.brk + o.brk, pin: a.pin + o.pin }), NONE);
  return Object.freeze({ elim: s.elim / os.length, brk: s.brk / os.length, pin: s.pin / os.length });
};

/** The outcome of an attack on one target unit; `own`: the unit is the firing side's own (only with `fixOwnMeleeFire`). */
interface TargetOutcome {
  o: Outcome;
  own: boolean;
}

/**
 * Whether the IFT attack `attack` made with `decl` cannot affect the vehicle `unit`. The rules resolve every IFT attack on
 * a vehicle in one place (`sk3/vehicleFire.ts`, `FP.applyResult`, "Infantry fire, MG fire and the Infantry Target Type"): a
 * Buttoned Up AFV takes no effect whatever the weapon, a Crew Exposed one lets its crew take the result (SK4 3.2.3, 7.7),
 * and so does a Buttoned Up Open-Topped one fired on from its own hex (SK4 7.13, `otExposedParts`). The To Kill attacks
 * (ordnance, a Flamethrower predesignating the vehicle, `decl.vsVehicle`, a DC) are other actions or the To Kill table
 * and are never judged here: a `vsVehicle` declaration keeps its old score. Anything that is not clearly a Buttoned Up
 * vehicle (a wreck, an unknown counter) keeps its old score too.
 */
function cannotAffectVehicle(env: QueryEnv, attack: FireAttackCtx, decl: FireDeclaration, unit: PieceId): boolean {
  const pc = env.state.pieces[unit];
  if (!pc || decl.vsVehicle !== undefined || pc.defId === UNKNOWN_DEF_ID) return false;
  const d = statics(env).counters[pc.defId];
  if (!d || !isVehicleDef(d) || isWreck(pc)) return false;
  return !isCe(pc) && otExposedParts(env, attack, unit).length === 0;
}

/**
 * The outcome per target unit of an infantry fire declaration (`fire` / `defFire`), on the same attack, column and
 * DRM path as R1's `infantryFireSeverity` (sighted firers only, the full `fire.drm` without secrets plus each target's
 * `fire.unitDrm`, the Area Fire column for Area Fire targets). A Location holding only a "?" stand-in is one target at
 * the Area Fire column with `pStandInMorale`; no target at all is no outcome. Throws where the rules cannot work the
 * attack out (`scoreFire2` catches). The gated fixes change the target set, and only when their flag is 1:
 *  - `fixSmallArmsVsVehicles`: a vehicle the attack cannot affect (`cannotAffectVehicle`) is no target (it would be read as a
 *    unit of morale `pStandInMorale`); with no target left the attack has no outcome, or the stand-in's where one is there;
 *  - `fixOwnMeleeFire`: the own units in a Melee Location, which the rules make targets of every attack on it
 *    (`buildAttack`), are marked `own` instead of being averaged in as hit targets.
 */
function targetOutcomes(env: QueryEnv, side: SideId, type: 'fire' | 'defFire', decl: FireDeclaration, p: Heuristic2Params): TargetOutcome[] {
  const whole = attackFor(env, side, type, decl);
  if (whole.targets.length === 0 && !hasEnemyStandIn(env, side, decl.target)) return [];
  const clear = new Map<LocId, boolean>();
  for (const part of whole.parts) {
    const loc = partLoc(env, part);
    if (!clear.has(loc)) clear.set(loc, firerLos(env, loc, decl).clear);
  }
  const attack: FireAttackCtx = { ...whole, parts: whole.parts.filter((x) => clear.get(partLoc(env, x)) === true) };
  if (attack.parts.length === 0) return [];

  const column = iftColumn(env, attackFp(env, attack));
  if (column === null) return [];
  const drm = withoutSecrets(env.explain('fire.drm', { attack }, 0)).value;
  const area = new Set(env.query('fire.areaTargets', { attack }, [] as PieceId[]));
  const targets = p.fixSmallArmsVsVehicles === 1 ? attack.targets.filter((u) => !cannotAffectVehicle(env, attack, decl, u)) : attack.targets;
  const areaColumn = area.size > 0 || targets.length === 0 ? iftColumn(env, attackFp(env, { ...attack, vsConcealed: true })) : null;

  if (targets.length === 0) return hasEnemyStandIn(env, side, decl.target) ? [{ o: iftOutcome(env, areaColumn, drm, p.pStandInMorale), own: false }] : [];
  return targets.map((u) => {
    const unitDrm = env.query('fire.unitDrm', { attack, unit: u }, 0);
    const own = p.fixOwnMeleeFire === 1 && env.state.pieces[u]?.side === side;
    return { o: iftOutcome(env, area.has(u) ? areaColumn : column, drm + unitDrm, moraleOf(env, env.state.pieces[u], p)), own };
  });
}

/**
 * Mean outcome per target unit of an infantry fire declaration (`targetOutcomes`); with `fixOwnMeleeFire` the own units of
 * a Melee Location are never counted as hit targets (the mean is over the enemy units; `scoreFire2` takes the own loss off).
 */
export function outcomeVector(env: QueryEnv, side: SideId, type: 'fire' | 'defFire', decl: FireDeclaration, p: Heuristic2Params): Outcome {
  return mean(targetOutcomes(env, side, type, decl, p).filter((t) => !t.own).map((t) => t.o));
}

/**
 * The value of an attack per target unit: `value` of the mean outcome. With `fixOwnMeleeFire` and own units among the
 * targets (an attack on a Melee Location hits both sides' personnel there), the own units count with the sign reversed:
 * (Σ value of the enemy units − Σ value of the own units) / (number of all targets). That is the old per-target mean with
 * the own units' break, reduction and elimination weighted exactly like an enemy's (`wBreak`, `wPin`, `wKill`) but as a
 * loss, so a fire that would mostly break own units scores below zero. Without own targets it is `value(mean)`, as before.
 */
function targetsValue(targets: TargetOutcome[], p: Heuristic2Params): number {
  if (!targets.some((t) => t.own)) return value(mean(targets.map((t) => t.o)), p);
  return targets.reduce((sum, t) => sum + (t.own ? -1 : 1) * value(t.o, p), 0) / targets.length;
}

const PERSONNEL: ReadonlySet<string> = new Set(['squad', 'hs', 'crew', 'leader']);

/** The visible enemy units in Location `loc`, sorted by id: personnel, "?" stand-ins and non-wrecked vehicles. */
function enemyUnitsIn(env: QueryEnv, side: SideId, loc: LocId): Piece[] {
  const counters = statics(env).counters;
  const out: Piece[] = [];
  for (const id of Object.keys(env.state.pieces).sort()) {
    const pc = env.state.pieces[id]!;
    if (pc.side === side || pc.loc.kind !== 'hex' || locOf(env.state, pc) !== loc) continue;
    if (pc.defId === UNKNOWN_DEF_ID) {
      out.push(pc);
      continue;
    }
    const d = counters[pc.defId];
    if (!d) continue;
    if (PERSONNEL.has(d.kind) || (d.kind === 'vehicle' && pc.tags['wreck'] !== true)) out.push(pc);
  }
  return out;
}

/** Victory-condition kinds that count enemy eliminations for the side whose tree holds them. */
const KILL_KINDS: ReadonlySet<string> = new Set(['eliminateCvp', 'fewerLosses', 'fewerMmcLost']);

/**
 * Whether eliminations count for the plan's side: an active leaf or a veto of its own tree that counts the enemy's
 * losses (`eliminateCvp`, `fewerLosses`, `fewerMmcLost`), or a `cvpBelow` cap of the opponent (its losses deny it).
 */
function killsCount(plan: TurnPlan): boolean {
  if (plan.active.leaves.some((l) => l.verb === 'killCvp' || KILL_KINDS.has(l.vcKind))) return true;
  if (plan.tree.vetoes.some((v) => KILL_KINDS.has(v.vcKind))) return true;
  return plan.opponent.vetoes.some((v) => v.vcKind === 'cvpBelow');
}

/** Casualty VP of the target units (the rules' `vp.casualty`; a stand-in or an unknown counter is worth 0). */
function cvpOf(env: QueryEnv, units: Piece[]): number {
  let s = 0;
  for (const u of units) {
    if (u.defId === UNKNOWN_DEF_ID || !env.state.pieces[u.id]) continue;
    try {
      s += env.query('vp.casualty', { unit: u.id }, 0);
    } catch {
      // unknown: worth nothing
    }
  }
  return s;
}

/**
 * How much a target matters to the plan: `wOtherTarget`, plus `wBlocker` when `targetHex` is a blocker, plus `wHolder`
 * when it is a goal hex or adjacent to one, plus `wKillVp` × the target units' casualty VP when eliminations count
 * (`killsCount`); times `pAlreadySuppressed` when every target unit is pinned or broken. `env` (an addition to the
 * brief's signature) gives the adjacency to a goal hex and the casualty VP.
 */
export function relevance(plan: TurnPlan, targetHex: HexId, targetUnits: Piece[], p: Heuristic2Params, env: QueryEnv): number {
  let r = p.wOtherTarget;
  if (plan.blockers.includes(targetHex)) r += p.wBlocker;
  const nearGoal = plan.goalHexes.some((g) => g === targetHex || hexDistance(env, g, targetHex) <= 1);
  if (nearGoal) r += p.wHolder;
  if (killsCount(plan)) r += p.wKillVp * cvpOf(env, targetUnits);
  if (targetUnits.length > 0 && targetUnits.every((u) => isPinned(u) || isBroken(u))) r *= p.pAlreadySuppressed;
  return r;
}

/** Holder of a piece (itself when it is not held). */
function holderOf(env: QueryEnv, id: PieceId): PieceId {
  const pc = env.state.pieces[id];
  return pc?.loc.kind === 'held' ? pc.loc.by : id;
}

/** The own units firing `a` (sorted, unique): inherent firers, SW holders, directors; the ordnance's holder. */
function firersOf(env: QueryEnv, a: Action): PieceId[] {
  const out: PieceId[] = [];
  if (a.type === 'fire' || a.type === 'defFire') {
    const d = a.decl as FireDeclaration;
    out.push(...d.units, ...d.sw.map((w) => holderOf(env, w)), ...(d.directors ?? []));
    if (d.director !== undefined) out.push(d.director);
  } else if (a.type === 'fire.ordnance' || a.type === 'defFire.ordnance') {
    const s = a.shot as OrdnanceShot;
    out.push(holderOf(env, s.weapon));
    if (s.director !== undefined) out.push(s.director);
  }
  return [...new Set(out)].sort();
}

const value = (o: Outcome, p: Heuristic2Params): number => p.wBreak * o.brk + p.wPin * o.pin + p.wKill * o.elim;

/** P(hit) of an ordnance shot from the To Hit chart; `pOrdnanceHit` when the rules give no number. */
function pHit(ctx: H2Context, type: string, shot: OrdnanceShot): number {
  const mode = PHASE_FIRE_MODE[ctx.view.phase] ?? (type === 'defFire.ordnance' ? 'first' : 'prep');
  try {
    const th = toHitNumber(ctx.env, shotContext(ctx.env, shot, mode, ctx.side));
    return th ? pAtMost(th.th) : ctx.p.pOrdnanceHit;
  } catch {
    return ctx.p.pOrdnanceHit;
  }
}

/**
 * Score of a fire action under the plan, null for a non-fire action:
 *  - `fire` / `defFire`: `wFire × relevance × (wBreak·brk + wPin·pin + wKill·elim)` minus `wFireOpportunity` in the
 *    side's own PFPh when a firer is not SUPPORT or HOLD (0 instead of the outcome when the rules cannot work the attack
 *    out); with `fixOwnMeleeFire` the own units of a Melee Location count as a loss (`targetsValue`), with
 *    `fixSmallArmsVsVehicles` a vehicle the attack cannot affect is no target (`cannotAffectVehicle`);
 *  - `fire.ordnance` / `defFire.ordnance`: `wFire × relevance × P(hit) × (wKill × pAfvKillGivenHit)` at an enemy
 *    vehicle (a Vehicle Target Type shot, or a hex holding a vehicle and no other unit), else × the outcome of the
 *    weapon's FP at the target hex's TEM on its units (with `fixOwnMeleeFire` the own personnel of a Melee hex count as a loss
 *    there too); 0 when the target hex holds no enemy unit or stand-in. Ordnance is never touched by `fixSmallArmsVsVehicles`.
 */
export function scoreFire2(ctx: H2Context, plan: TurnPlan, a: Action): number | null {
  const { env, side, p } = ctx;
  switch (a.type) {
    case 'fire':
    case 'defFire': {
      const decl = a.decl as FireDeclaration;
      let targets: TargetOutcome[];
      try {
        targets = targetOutcomes(env, side, a.type, decl, p);
      } catch {
        fireDiagnostics.outcomeThrows++;
        targets = [];
      }
      const hex = hexOfLoc(decl.target);
      const rel = relevance(plan, hex, enemyUnitsIn(env, side, decl.target), p, env);
      const ownPfph = ctx.view.phase === 'PFPh' && ctx.view.attacker === side;
      const offPlan =
        ownPfph &&
        firersOf(env, a).some((u) => {
          const r = plan.byUnit.get(u)?.role;
          return r !== 'support' && r !== 'hold';
        });
      const s = p.wFire * rel * targetsValue(targets, p) - (offPlan ? p.wFireOpportunity : 0);
      return Number.isFinite(s) ? s : 0;
    }
    case 'fire.ordnance':
    case 'defFire.ordnance': {
      const shot = a.shot as OrdnanceShot;
      const hex = hexOfLoc(shot.target);
      const units = enemyUnitsIn(env, side, shot.target);
      if (units.length === 0) return 0;
      const counters = statics(env).counters;
      const people = units.filter((u) => counters[u.defId]?.kind !== 'vehicle');
      const vehicle = enemyVehicleAt(env, hex, side);
      let v: number;
      if (vehicle && (shot.targetType === 'VTT' || people.length === 0)) {
        v = p.wKill * p.pAfvKillGivenHit;
      } else {
        if (people.length === 0) return 0;
        const column = iftColumn(env, ordnanceFp(env, shot.weapon));
        const tem = env.query('hex.tem', { hex }, 0);
        // An attack on a Melee Location hits both sides' personnel there (ordnance.ts); `fixOwnMeleeFire` counts the own ones as a loss.
        const own = p.fixOwnMeleeFire === 1 && inMelee(env, shot.target) ? personnelAt(env, shot.target, side) : [];
        const targets: TargetOutcome[] = [
          ...people.map((u) => ({ o: iftOutcome(env, column, tem, moraleOf(env, u, p)), own: false })),
          ...own.map((u) => ({ o: iftOutcome(env, column, tem, moraleOf(env, u, p)), own: true })),
        ];
        v = targetsValue(targets, p);
      }
      const s = p.wFire * relevance(plan, hex, units, p, env) * pHit(ctx, a.type, shot) * v;
      return Number.isFinite(s) ? s : 0;
    }
    default:
      return null;
  }
}

/**
 * The fire action to take: the best `scoreFire2` when it is at least `fireEndBelow` (`pDefFireEndBelow` for a
 * defending side, `plan.posture !== null`), else null (leave the decision to the next handler, which ends the phase).
 * Exact ties go to the smallest firer key (sorted firer ids), then `rand`.
 */
export function chooseFire(ctx: H2Context, plan: TurnPlan, legal: Action[]): Action | null {
  let best: { a: Action; key: string }[] = [];
  let bestScore = -Infinity;
  for (const a of legal) {
    const s = scoreFire2(ctx, plan, a);
    if (s === null) continue;
    if (s > bestScore) {
      bestScore = s;
      best = [];
    }
    if (s === bestScore) best.push({ a, key: firersOf(ctx.env, a).join(',') });
  }
  const endBelow = plan.posture !== null ? ctx.p.pDefFireEndBelow : ctx.p.fireEndBelow;
  if (best.length === 0 || bestScore < endBelow) return null;
  const minKey = best.reduce((m, x) => (x.key < m ? x.key : m), best[0]!.key);
  const tied = best.filter((x) => x.key === minKey);
  if (tied.length === 1) return tied[0]!.a;
  return tied[Math.min(tied.length - 1, Math.floor(ctx.rand() * tied.length))]!.a;
}
