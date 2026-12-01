/** Tunable weights and limits of the heuristic bot. */
export interface HeuristicParams {
  /** Weight of progress toward scenario objectives. */
  wObjective: number;
  /** Weight of expected fire damage dealt. */
  wFire: number;
  /** Weight of the cover a position offers. */
  wCover: number;
  /** Weight of exposure to enemy fire (penalty). */
  wExposure: number;
  /** Weight of staying close to friendly units. */
  wCohesion: number;
  /** End the phase when the best action scores below this value. */
  endBelow: number;
  /** Hard cap on actions taken in one phase. */
  maxActionsPerPhase: number;
}

export const DEFAULT_PARAMS: HeuristicParams = {
  wObjective: 1,
  wFire: 0.6,
  wCover: 0.3,
  wExposure: 0.4,
  wCohesion: 0.2,
  endBelow: 0,
  maxActionsPerPhase: 150,
};

/**
 * Defaults with `over` applied on top; never mutates `DEFAULT_PARAMS`. An override that is `undefined` or not a finite
 * number is dropped (it would otherwise turn every score into NaN and silently change the parameter hash).
 */
export function mergeParams(over: Partial<HeuristicParams> = {}): HeuristicParams {
  const kept = Object.entries(over).filter(([, v]) => typeof v === 'number' && Number.isFinite(v));
  return { ...DEFAULT_PARAMS, ...Object.fromEntries(kept) };
}
