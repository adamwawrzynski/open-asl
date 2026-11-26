/**
 * UCB1 over the macro-actions (presets) of a search bot (SRC-002, SRC-005, SRC-003).
 *
 * A pure function of its configuration and of the values its evaluator returns: no clock, no `Math.random`, no state kept
 * between calls. The evaluator is the rollout of the caller; it gets the preset chosen for each own Player Turn (`path`, one
 * entry per turn: `depthTurns` entries) and the rollout index, which is the number of earlier evaluations of the same
 * macro-action (the preset at depth 1, the ordered pair at depth 2): its j-th visit gets index j. The caller derives its dice
 * from that index, so the macro-actions compared at one index see the same dice (common random numbers, SRC-003); the first
 * round gives index 0 to every macro-action.
 *
 * Search. Every preset (depth 1) or every ordered pair of presets (depth 2) is evaluated once first, in index order. Then each
 * simulation descends the tree by UCB1: it maximises `mean + exploration * sqrt(ln N / n)` (N: visits of the parent, n: visits
 * of the child), ties to the lowest index. At depth 2 the first level selects a first preset among all of them and the second
 * level a second preset among those under the chosen first one. The mean of a first preset is over every simulation that went
 * through it, exploratory second-level visits included. The chosen preset is the first-level one with the highest mean
 * (ties to the lowest index), not the most visited.
 * `sims` simulations are evaluated, one at a time, exactly.
 */

/**
 * The rollout of the caller: the preset index per own Player Turn and the rollout index (earlier visits of the same path);
 * returns the value of the position reached, which must be a finite number.
 */
export type UcbEvaluator = (path: number[], rolloutIndex: number) => number | Promise<number>;

export interface UcbConfig {
  /** Number of macro-actions, at least 1. */
  presetCount: number;
  /** Simulations per search: 0 (no search) or at least `presetCount ** depthTurns`. */
  sims: number;
  /** Own Player Turns in the tree: 1, or 2 for a second level of presets. */
  depthTurns: 1 | 2;
  /** The UCB1 exploration constant, default `Math.SQRT2`. */
  exploration?: number;
}

export interface UcbResult {
  /** The first-level preset with the highest mean value. */
  choice: number;
  /** Simulations that went through each first-level preset. */
  visits: number[];
  /** Mean value of each first-level preset. */
  means: number[];
  /** Evaluator calls made; always `sims`. */
  evaluations: number;
}

interface Stat {
  n: number;
  sum: number;
}

/** Throws a `RangeError` naming the offending setting when `config` is not a valid search configuration (SRC-002). */
export function validateUcbConfig(config: UcbConfig): void {
  const { presetCount, sims, depthTurns, exploration } = config;
  if (!Number.isInteger(presetCount) || presetCount < 1) throw new RangeError(`presetCount must be a whole number >= 1, got ${presetCount}`);
  if (depthTurns !== 1 && depthTurns !== 2) throw new RangeError(`depthTurns must be 1 or 2, got ${depthTurns}`);
  if (exploration !== undefined && !(Number.isFinite(exploration) && exploration >= 0)) throw new RangeError(`exploration must be a finite number >= 0, got ${exploration}`);
  if (!Number.isInteger(sims) || sims < 0) throw new RangeError(`sims must be a whole number >= 0, got ${sims}`);
  const minimum = presetCount ** depthTurns;
  if (sims !== 0 && sims < minimum) {
    throw new RangeError(`sims must be 0 or at least ${minimum} (${presetCount} presets ^ depthTurns ${depthTurns}), got ${sims}`);
  }
}

/** The UCB1 choice among `stats` (all visited), `total` visits in their parent; ties to the lowest index. */
function select(stats: Stat[], total: number, exploration: number): number {
  let best = 0;
  let bestScore = -Infinity;
  const logTotal = Math.log(total);
  for (let i = 0; i < stats.length; i++) {
    const s = stats[i]!;
    const score = s.sum / s.n + exploration * Math.sqrt(logTotal / s.n);
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  }
  return best;
}

const fresh = (count: number): Stat[] => Array.from({ length: count }, () => ({ n: 0, sum: 0 }));

/**
 * Runs the search. Returns `null` when `sims` is 0 (no search: the caller plays plain Heuristic 2), else the result.
 * Rejects (before any evaluation) with a `RangeError` naming the setting when the configuration is invalid; rejects with
 * the evaluator's error when the evaluator throws (an abort), leaving nothing behind.
 */
export async function ucbSearch(config: UcbConfig, evaluator: UcbEvaluator): Promise<UcbResult | null> {
  validateUcbConfig(config);
  const { presetCount, sims, depthTurns } = config;
  if (sims === 0) return null;
  const exploration = config.exploration ?? Math.SQRT2;

  const first = fresh(presetCount);
  const second = depthTurns === 2 ? first.map(() => fresh(presetCount)) : [];
  let evaluations = 0;

  const simulate = async (path: number[]): Promise<void> => {
    const stats = [first[path[0]!]!, ...(path.length === 2 ? [second[path[0]!]![path[1]!]!] : [])];
    const leaf = stats[stats.length - 1]!;
    const value = await evaluator(path, leaf.n);
    evaluations++;
    if (!Number.isFinite(value)) throw new RangeError(`the evaluator must return a finite value, got ${value} for path [${path}]`);
    for (const stat of stats) {
      stat.n++;
      stat.sum += value;
    }
  };

  for (let i = 0; i < presetCount; i++) {
    if (depthTurns === 1) await simulate([i]);
    else for (let j = 0; j < presetCount; j++) await simulate([i, j]);
  }
  while (evaluations < sims) {
    const i = select(first, evaluations, exploration);
    await simulate(depthTurns === 1 ? [i] : [i, select(second[i]!, first[i]!.n, exploration)]);
  }

  let choice = 0;
  for (let i = 1; i < presetCount; i++) if (first[i]!.sum / first[i]!.n > first[choice]!.sum / first[choice]!.n) choice = i;
  return { choice, visits: first.map((s) => s.n), means: first.map((s) => s.sum / s.n), evaluations };
}
