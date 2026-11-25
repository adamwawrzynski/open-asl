/** Tunable weights and limits of the Heuristic 2 (maneuver-first) bot. Every tunable lives here so CMA-ES can optimise it. */
export interface Heuristic2Params {
  // movement / path
  /** Weight of the expected fire a path is exposed to (penalty). */
  wPathExposure: number;
  /** Weight of the cover a path offers. */
  wPathCover: number;
  /** A move is stopped when the threat of the next hex exceeds this (scaled by the stack's strength). */
  pStopThreat: number;
  /** Weight of the turn pressure: how much the remaining turn budget pushes stacks forward. */
  wUrgency: number;
  /** With this many own Player Turns (or fewer) left, every stack in reach goes all in. */
  pAllInTurns: number;
  /** Hard cap on non-end actions taken in one `(turn, phase)` pair. */
  maxActionsPerPhase: number;
  // roles / plan
  /** How much more movement than needed the plan keeps in hand before it commits stacks to fire support. */
  pManeuverSurplus: number;
  /** Smallest share of the force (by fire power) kept as support. */
  pMinSupportShare: number;
  /**
   * Demand (stacks) of an active branch whose leaves all need no bodies (`afv`, `killCvp`, `losFp`, `fallback`) but give
   * goal hexes: with 0 nobody would move and every SUPPORT stack would prep fire away its movement.
   */
  pMinDemand: number;
  /** A stack sees a blocker within this many times its normal range (with a clear LOS). */
  pBlockerRangeFactor: number;
  /** Normal range assumed for a vehicle stack's machine guns when looking for blockers. */
  pVehicleRange: number;
  /** Extra `controlHexes` goal hexes the plan adds on top of those still required (the nearest to the own stacks). */
  pSpareTargets: number;
  /** A goal branch is replaced only when another is better by this margin (hysteresis). */
  pSwitchMargin: number;
  /** Fire-power ratio from which a defender counterattacks. */
  pCounterattackRatio: number;
  /** Weight of preserving own units (casualty aversion). */
  wPreserve: number;
  // fire
  /** Weight of expected fire damage dealt. */
  wFire: number;
  /** Do not fire when the best fire scores below this value. */
  fireEndBelow: number;
  /**
   * `fireEndBelow` of a side that only defends (no offensive victory conditions of its own). Lower than the attacker's:
   * a defender has no blockers, so a target outside the goal region scores `wOtherTarget` and 0.3 would drop every
   * defensive shot with an outcome value below 0.5 (diagnosis M1-heuristic2-defender, C1).
   */
  pDefFireEndBelow: number;
  /**
   * 1: the defender reads the attacker's goal tree with the achieved reversible leaves kept (an achieved Control /
   * presence / ... goal can still be undone, so the posture stays `hold` and its goal hexes stay). 0: the achieved leaves
   * are dropped, as Heuristic 2.0 did before the defender fix (once the goal holds the posture falls through to `clear`).
   * A number (0 or 1) rather than a boolean so the parameter set keeps one kind of tunable for the optimiser.
   */
  pDefKeepAchieved: number;
  /** Weight of breaking a target. */
  wBreak: number;
  /** Weight of pinning a target. */
  wPin: number;
  /** Weight of killing a target. */
  wKill: number;
  /** Weight of hitting a stack that blocks the path. */
  wBlocker: number;
  /** Weight of hitting a stack that holds an objective. */
  wHolder: number;
  /** Weight of a target that is neither a blocker nor a holder. */
  wOtherTarget: number;
  /** Factor of the value of a target that is already suppressed. */
  pAlreadySuppressed: number;
  /** Weight of the casualty victory points a kill is worth. */
  wKillVp: number;
  /** Weight of holding fire for a better opportunity. */
  wFireOpportunity: number;
  /** Assumed To Hit chance of ordnance. */
  pOrdnanceHit: number;
  /** Assumed chance that a hit kills an AFV. */
  pAfvKillGivenHit: number;
  // threat / knowledge
  /** Factor of the threat of an enemy that is suppressed. */
  pSuppressedThreatFactor: number;
  /** Fire power assumed for an unknown ("?") stand-in. */
  pStandInFp: number;
  /** Morale assumed for an unknown ("?") stand-in. */
  pStandInMorale: number;
  // soft vetoes
  /** Weight of the risk of a casualty-victory-point loss (soft penalty, never a hard constraint). */
  wVetoRisk: number;
  /** Weight of the loss ratio (soft penalty, never a hard constraint). */
  wLossRatio: number;
  // time
  /** Turns of margin kept against the secret game length. */
  pSecretLengthMargin: number;
  // vehicles
  /** Most turret changes a vehicle makes in one Player Turn. */
  pMaxTurretChanges: number;
  // --- vehicle support range (Task 8 fix round) ---
  /**
   * With verb `afv` a vehicle is SUPPORT (fires, does not move) only while a blocker it sees lies within this many hexes;
   * farther away it is RESERVE and free to move up in the MPh.
   */
  pAfvSupportRange: number;
  // --- end of vehicle support range ---
  // --- play fixes (fix-heuristic2-play-defects) ---
  // Each is a number (0 or 1) rather than a boolean so the parameter set keeps one kind of tunable for the optimiser.
  // 0 = the behaviour of Heuristic 2.1 (every existing bot keeps its decisions bit for bit); 1 = the fix. Never searched.
  /** 1: a Control target hex held only by vehicles does not count as held (a vehicle gains no building Control), so infantry keep it as a goal; 0: as before. */
  fixVehicleInTarget: number;
  /** 1: a `losFp` leaf demands as many MANEUVER stacks as the missing firepower needs and takes only goal hexes within the stack's normal range; 0: as before. */
  fixLosFp: number;
  /** 1: an attack on a Location in Melee never counts own units as targets and subtracts the expected own loss from its value; 0: as before. */
  fixOwnMeleeFire: number;
  /** 1: vehicle targets of weapons that cannot harm them (small arms, machine guns) score 0; 0: as before. */
  fixSmallArmsVsVehicles: number;
  /** 1: at a Close Combat declaration every own unit the rules allow to attack declares the attack, whatever its role; 0: only MANEUVER units on goal hexes. */
  fixCcAttack: number;
  /** 1: a defender against area-clearing conditions (verb `clear`) holds with the condition's area hexes as goal hexes; 0: as before. */
  fixClearPosture: number;
  // --- end of play fixes ---
  // booleans
  /** Advance into Close Combat. */
  useCcAdvance: boolean;
  /** Vehicles move onto the map (enter). */
  vehiclesEnter: boolean;
  /** Record the longest secret game length when the side has victory conditions of its own. */
  secretLengthLongest: boolean;
}

export const DEFAULT_PARAMS2: Heuristic2Params = {
  wPathExposure: 1.0,
  wPathCover: 0.5,
  pStopThreat: 2.0,
  wUrgency: 2.0,
  pAllInTurns: 1.5,
  maxActionsPerPhase: 150,
  pManeuverSurplus: 1.5,
  pMinSupportShare: 0.25,
  pMinDemand: 1,
  pBlockerRangeFactor: 2,
  pVehicleRange: 6,
  pSpareTargets: 1,
  pSwitchMargin: 0.2,
  pCounterattackRatio: 1.5,
  wPreserve: 1.0,
  wFire: 1.0,
  fireEndBelow: 0.3,
  pDefFireEndBelow: 0.15,
  pDefKeepAchieved: 1,
  wBreak: 1.0,
  wPin: 0.5,
  wKill: 1.2,
  wBlocker: 1.0,
  wHolder: 1.0,
  wOtherTarget: 0.6,
  pAlreadySuppressed: 0.2,
  wKillVp: 0.3,
  wFireOpportunity: 0.5,
  pOrdnanceHit: 0.4,
  pAfvKillGivenHit: 0.5,
  pSuppressedThreatFactor: 0.2,
  pStandInFp: 4,
  pStandInMorale: 7,
  wVetoRisk: 0.5,
  wLossRatio: 0.5,
  pSecretLengthMargin: 1,
  pMaxTurretChanges: 1,
  // --- vehicle support range (Task 8 fix round) ---
  pAfvSupportRange: 5,
  // --- end of vehicle support range ---
  // --- play fixes (fix-heuristic2-play-defects) ---
  fixVehicleInTarget: 0,
  fixLosFp: 0,
  fixOwnMeleeFire: 0,
  fixSmallArmsVsVehicles: 0,
  fixCcAttack: 0,
  fixClearPosture: 0,
  // --- end of play fixes ---
  useCcAdvance: true,
  vehiclesEnter: true,
  secretLengthLongest: true,
};

/**
 * Defaults with `over` applied on top; never mutates `DEFAULT_PARAMS2`. An override is dropped when its key is not a
 * parameter, it is `undefined`, it is a number that is not finite, or its `typeof` differs from the default's (a
 * stray value would otherwise turn scores into NaN and silently change the parameter hash).
 */
export function mergeParams2(over: Partial<Heuristic2Params> = {}): Heuristic2Params {
  const merged: Record<string, unknown> = { ...DEFAULT_PARAMS2 };
  for (const [k, v] of Object.entries(over)) {
    if (!Object.hasOwn(DEFAULT_PARAMS2, k) || v === undefined) continue;
    const def = (DEFAULT_PARAMS2 as unknown as Record<string, unknown>)[k];
    if (typeof v !== typeof def) continue;
    if (typeof v === 'number' && !Number.isFinite(v)) continue;
    merged[k] = v;
  }
  return merged as unknown as Heuristic2Params;
}
