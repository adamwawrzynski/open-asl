/**
 * `greedy2` (SRC-004): a one-step lookahead over Heuristic 2. At each decision of a `SEARCH_SCENARIO` it takes the `k` best
 * choices of Heuristic 2, applies each to the view with the engine, values the resulting position with `evaluate`
 * (EVL-001) for its own seat and plays the highest valued one. In every other scenario it plays plain Heuristic 2 and counts
 * the decision as a fallback (SRC-001).
 *
 * The candidates. Heuristic 2 returns one action per request and exposes no ranking, and `heuristic2/*` is not edited, so
 * the ranking is read through the policy itself: the first candidate is what the session's own policy plays on `legal`; the
 * second is what a second policy plays when the first candidate is removed from `legal`, the third what a third plays with
 * the first two removed, and so on (rank r is a policy of its own, asked at every decision, so each keeps the memory a
 * Heuristic 2 session keeps: plan, loop caps). Hence (1) the first candidate is exactly plain Heuristic 2 on the same game
 * and seed, and with `k` 1 no other policy is asked and no position is evaluated: the decisions equal plain Heuristic 2;
 * (2) ties and equal values are broken by this order (`selectBest` takes the first of the equal best); (3) the memory of
 * the first policy records the first candidate even when another one is played, and the memory of rank r records what rank r
 * proposed; both only matter for the loop cap and the plans, which are read from the view again at every decision. The
 * tie-break generator `req.rand` goes to the first policy only (so it draws exactly what plain Heuristic 2 draws); the other
 * ranks share one generator of their own, `rngFor(seed, seat, 'greedy2-alt')`.
 *
 * Dice. A redacted view carries the constant generator `VIEW_RNG`, so a candidate applied to it would roll the same dice at
 * every decision. The view is copied with the generator of `rolloutSeed(matchSeed, seat, view.seq, 0)` (`viewWithSeed`):
 * `view.seq` (events applied so far) is the decision index and is a function of the view, the rollout index is 0. All
 * candidates of a decision share the seed (common random numbers: they are compared on identical dice), every decision has
 * its own. The unfrozen engine of `sim.ts` applies the action; the view itself is not changed.
 *
 * Statistics (`SearchSession.stats()`) are counters read by nobody in here; the clock only fills `wallMs`.
 *
 * Errors. A throw while collecting or evaluating the candidates (an action the engine rejects, an evaluator that throws, a
 * value that is not a finite number) is counted in `swallowedErrors` and the decision is the first candidate, Heuristic 2's
 * own choice. An error of the first policy itself is not swallowed (plain Heuristic 2 would not swallow it either).
 */
import type { Action, Engine, GameState, SideId } from '@asl/engine';
import type { BotChoose, BotInit, BotRuntime } from '../types';
import { paramsHash, rngFor } from '../util';
import { mergeParams2 } from '../heuristic2/params';
import type { Heuristic2Params } from '../heuristic2/params';
import { createHeuristic2Policy } from '../heuristic2/policy';
import { evaluate as evaluateView } from './eval';
import { isSearchScenario } from './scenarios';
import { rolloutSeed, viewWithSeed } from './seeds';
import { simEngineFor } from './sim';
import { copySearchStats, newSearchStats } from './stats';
import type { SearchSession } from './stats';

export interface Greedy2Config {
  /** How many of Heuristic 2's best choices are compared: a whole number >= 1; 1 plays plain Heuristic 2. */
  k: number;
  /** Overrides of the Heuristic 2 parameters the bot plays with (and takes its candidates from). */
  base: Partial<Heuristic2Params>;
}

/** The default configuration (SRC-008): `k` 3, the default Heuristic 2 parameters. */
export const DEFAULT_GREEDY2_CONFIG: Readonly<Greedy2Config> = Object.freeze({ k: 3, base: Object.freeze({}) });

/** Hooks of the bot that are not part of its configuration (tests). */
export interface Greedy2Options {
  /** The value of a position for a seat; default `evaluate` of EVL-001. */
  evaluate?: (view: GameState, seat: SideId, engine: Engine) => number;
  /** The clock `wallMs` is measured with (ms); default `performance.now`. It decides nothing. */
  now?: () => number;
}

/** `greedy2`: a bot whose sessions report their statistics. */
export interface Greedy2Bot extends BotRuntime {
  start(init: BotInit): Promise<SearchSession>;
}

/** A `RangeError` naming `k` unless it is a whole number >= 1. */
export function validateGreedy2Config(config: Greedy2Config): void {
  if (!Number.isInteger(config.k) || config.k < 1) throw new RangeError(`greedy2: k must be a whole number >= 1, got ${config.k}`);
}

/** The index of the highest value; the first of the equal best (that is Heuristic 2's order) wins. `values` is not empty. */
export function selectBest(values: readonly number[]): number {
  let best = 0;
  for (let i = 1; i < values.length; i++) if (values[i]! > values[best]!) best = i;
  return best;
}

export function makeGreedy2Bot(config: Partial<Greedy2Config> = {}, options: Greedy2Options = {}): Greedy2Bot {
  // An entry that is `undefined` takes the default, as if it were absent.
  const cfg: Greedy2Config = {
    k: config.k ?? DEFAULT_GREEDY2_CONFIG.k,
    base: config.base ?? DEFAULT_GREEDY2_CONFIG.base,
  };
  validateGreedy2Config(cfg);
  const params = mergeParams2(cfg.base);
  const k = cfg.k;
  const evaluate = options.evaluate ?? evaluateView;
  const now = options.now ?? ((): number => performance.now());
  const description = { k, base: { ...params } };
  const hash = paramsHash(description);
  return {
    id: 'greedy2',
    name: 'Greedy search over Heuristic 2',
    version: '0.1-wip',
    describe: () => ({ params: structuredClone(description), paramsHash: hash }),
    supports: () => true,
    start: async (init: BotInit): Promise<SearchSession> => {
      const stats = newSearchStats();
      const searches = isSearchScenario(init.scenario.id);
      const seat = init.side;
      const engine = simEngineFor(init.engine);
      const first = createHeuristic2Policy(init, params);
      // Ranks 2..k, built when first needed; all read the same views as the first policy.
      const alternates: ((req: BotChoose) => Action)[] = [];
      const altRand = rngFor(init.seed, seat, 'greedy2-alt');

      /** The k best choices of Heuristic 2 on `req.legal`, in its order, starting with `chosen` (rank 1). */
      function candidatesOf(req: BotChoose, chosen: Action): Action[] {
        const out = [chosen];
        let rest = req.legal.filter((a) => a !== chosen);
        while (out.length < k && rest.length > 0) {
          const rank = out.length - 1;
          const policy = (alternates[rank] ??= createHeuristic2Policy(init, params));
          const next = policy({ ...req, legal: rest, rand: altRand });
          if (!rest.includes(next)) throw new Error(`greedy2: rank ${rank + 2} of Heuristic 2 is not a legal action`);
          out.push(next);
          rest = rest.filter((a) => a !== next);
        }
        return out;
      }

      return {
        choose: async (req: BotChoose): Promise<Action> => {
          stats.decisions++;
          const chosen = first(req);
          if (!searches) {
            stats.fallbacks++;
            return chosen;
          }
          if (k === 1 || req.legal.length < 2) return chosen;
          const t0 = now();
          try {
            const candidates = candidatesOf(req, chosen);
            const start = viewWithSeed(req.view, rolloutSeed(init.seed, seat, req.view.seq, 0));
            const values = candidates.map((a) => {
              const v = evaluate(engine.submit(start, a).state, seat, engine);
              if (!Number.isFinite(v)) throw new RangeError(`greedy2: the value of a candidate is not a finite number: ${v}`);
              return v;
            });
            stats.searches++;
            if (values.some((v) => v !== values[0])) stats.unequalDecisions++;
            return candidates[selectBest(values)]!;
          } catch (error) {
            stats.searches++;
            stats.swallowedErrors++;
            stats.lastError = error instanceof Error ? error.message : String(error);
            return chosen;
          } finally {
            stats.wallMs += now() - t0;
          }
        },
        dispose: () => {},
        stats: () => copySearchStats(stats),
      };
    },
  };
}
