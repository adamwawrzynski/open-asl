/**
 * `mcts2` (SRC-005): a turn-level search over Heuristic 2 parameter presets. At its FIRST decision of each own Player Turn, in
 * a `SEARCH_SCENARIO`, it runs one search: `ucbSearch` (UCB1) over the presets with `sims` rollouts; each rollout plays the rest
 * of the own Player Turn with the preset, then `opponentTurns` Player Turns of the opponent, valued by `evaluate` for the bot's
 * seat (`rollout` of `sim.ts`), or by `evaluateLearned` of the configured `value` model (VAL-006). The preset with the highest mean is then played by Heuristic 2 until the next search. In every
 * other scenario it plays plain Heuristic 2 and counts each decision as a fallback (SRC-001).
 *
 * Player Turns. A Player Turn is the `(turn, attacker)` pair of the view, as in `sim.ts`. A search starts at a `choose` whose
 * view is a Player Turn of the bot's seat (`view.attacker` is the seat) that has not been searched yet. A search that failed
 * (a swallowed error) still counts as the search of its Player Turn and is not repeated; one that was aborted does not, so the
 * next `choose` of that Player Turn searches again.
 *
 * The preset in force. The bot holds one Heuristic 2 policy per distinct preset (and one for `base`, which is also the
 * policy of a preset without overrides, so with only `default` or with `sims` 0 one policy plays the whole game and the
 * decisions are exactly plain Heuristic 2's). With exactly one preset (and `sims` >= 1) that preset's policy plays the whole
 * game, without a search: Heuristic 2 with `base` + its overrides. A search switches the policy in force to the chosen preset's, and it stays in force
 * until the next search: that is the rest of the own Player Turn and the defensive decisions of the following opponent turn,
 * as in the rollouts, where the segment's preset plays all of the seat's decisions. Before the first search (and after a
 * swallowed error, for that Player Turn) the policy of `base` plays. A policy keeps its own memory (plan, loop caps) and
 * only sees the decisions it plays; plans are rebuilt from the view every Player Turn. The tie-break generator `req.rand` goes
 * to whichever policy plays, so it draws what plain Heuristic 2 draws.
 *
 * Search effort and dice. Exactly `sims` rollouts per search (SRC-002); with `sims` 0 or a single preset there is nothing to
 * choose between and no search is made. The rollout seed derives from the match seed, the seat, the search index and the
 * rollout index the UCB gives, so presets compared at one index share their dice (SRC-003). The search index is the number
 * of searches made so far in the game, a per-session counter: a session rebuilt to resume a game mid-way restarts it, so an
 * application that resumes a game gets other seeds than the original game had. Nothing in a decision reads the clock or the
 * statistics.
 *
 * Cooperative search (SRC-009). One `Slicer` per search is shared by its rollouts; it yields to the event loop every
 * `runtime.sliceMs` (default 30) of work and rejects with an `AbortError` at a yield when `req.signal` is aborted. `choose`
 * rethrows that error; the arena builds the bot with `sliceMs` 0, which never yields. Yielding changes no decision.
 *
 * Errors. A throw inside a search that is not an abort (a rollout that throws, a value that is not finite) is counted in
 * `swallowedErrors`, its message is kept in `lastError`, and the decision is plain Heuristic 2's with `base`.
 */
import type { Action, Engine, GameState, SideId } from '@asl/engine';
import type { BotChoose, BotInit, BotRuntime } from '../types';
import { isRecord, paramsHash } from '../util';
import { DEFAULT_PARAMS2, mergeParams2 } from '../heuristic2/params';
import type { Heuristic2Params } from '../heuristic2/params';
import { createHeuristic2Policy } from '../heuristic2/policy';
import { isSearchScenario } from './scenarios';
import { createSlicer, playerTurnOf, rollout as simulate } from './sim';
import { evaluateLearned, VALUE_FEATURE_NAMES } from './value';
import type { ValueModel } from './value';
import type { RolloutSpec, RunOptions, SimStats } from './sim';
import { copySearchStats, newSearchStats } from './stats';
import type { SearchSession } from './stats';
import { ucbSearch, validateUcbConfig } from './ucb';

/** A macro-action: a built-in name (`default`: no override, `allin`) or a vector of Heuristic 2 parameter overrides. */
export type Mcts2Preset = 'default' | 'allin' | Partial<Heuristic2Params>;

export interface Mcts2Config {
  /** Rollouts per search: 0 (never search) or at least `presets.length ** depthTurns`. */
  sims: number;
  /** The macro-actions; at least one. */
  presets: readonly Mcts2Preset[];
  /** Own Player Turns in the tree: 1, or 2 for a second level of presets. */
  depthTurns: 1 | 2;
  /** Opponent Player Turns a rollout plays after each own segment: a whole number >= 1 (>= 0 with `value`; 0 needs `depthTurns` 1). */
  opponentTurns: number;
  /** The UCB1 exploration constant, a finite number >= 0. */
  exploration: number;
  /** Heuristic 2 parameter overrides the bot plays with (under every preset). */
  base: Partial<Heuristic2Params>;
  /**
   * The learned value (VAL-006): a model returned by `loadValueModel`. When present, every rollout is valued by `evaluateLearned`
   * for the bot's seat instead of `evaluate`, and `opponentTurns` may be 0. Absent: R3's bot exactly. Resolving a path or a hash
   * into a model is the host's job.
   */
  value?: ValueModel;
}

/** The built-in presets of SRC-005. */
export const BUILTIN_PRESETS: Readonly<Record<'default' | 'allin', Readonly<Partial<Heuristic2Params>>>> = Object.freeze({
  default: Object.freeze({}),
  allin: Object.freeze({ wPathExposure: 0, pStopThreat: 1e9, pAllInTurns: 99, pManeuverSurplus: 99, wVetoRisk: 0, wLossRatio: 0 }),
});

/** The default configuration (SRC-008); a bot built without a configuration uses it. `sims` is 16, the primary budget that passed validation (SEA-004), set at delivery (SEA-006). */
export const DEFAULT_MCTS2_CONFIG: Readonly<Mcts2Config> = Object.freeze({
  sims: 16,
  presets: Object.freeze(['default', 'allin'] as const),
  depthTurns: 1,
  opponentTurns: 1,
  exploration: Math.SQRT2,
  base: Object.freeze({}),
});

/** Hooks of the bot that are not part of its configuration (they are not in `describe()` or its hash). */
export interface Mcts2Runtime {
  /** Work in ms after which a search yields to the event loop; default 30, `0` or `Infinity` never yields (the arena). */
  sliceMs?: number;
  /** The clock of the slicer and of `wallMs` (ms); default `performance.now`. It decides nothing but when to yield. */
  now?: () => number;
  /** Cap on the engine actions of one rollout (`maxActions` of `sim.ts`, default 5000); tests lower it to force truncated rollouts. */
  maxRolloutActions?: number;
  /** The rollout; default `rollout` of `sim.ts`. Injectable for tests. */
  rollout?: (spec: RolloutSpec, run: RunOptions) => Promise<number>;
}

/** `mcts2`: a bot whose sessions report their statistics. */
export interface Mcts2Bot extends BotRuntime {
  start(init: BotInit): Promise<SearchSession>;
}

interface ResolvedPreset {
  name: string;
  overrides: Partial<Heuristic2Params>;
}

/** What one search ran: the rollouts it completed, and the simulator's counters (for the truncated ones). */
interface Ran {
  done: number;
  sim: SimStats;
}

const bad = (message: string): RangeError => new RangeError(`mcts2: ${message}`);

/** Checks `over` key by key against the Heuristic 2 parameter vector (as ARN-001 does); nothing is dropped silently. */
function validateOverrides(over: unknown, where: string): Partial<Heuristic2Params> {
  if (!isRecord(over)) throw bad(`${where} must be an object of Heuristic 2 parameters`);
  const problems: string[] = [];
  for (const [key, value] of Object.entries(over)) {
    if (!Object.hasOwn(DEFAULT_PARAMS2, key)) {
      problems.push(`unknown parameter "${key}"`);
      continue;
    }
    const expected = typeof (DEFAULT_PARAMS2 as unknown as Record<string, unknown>)[key];
    if (typeof value !== expected) problems.push(`"${key}" must be a ${expected}, got ${typeof value}`);
    else if (typeof value === 'number' && !Number.isFinite(value)) problems.push(`"${key}" must be a finite number, got ${value}`);
  }
  if (problems.length > 0) throw bad(`${where}: ${problems.join('; ')}`);
  return over as Partial<Heuristic2Params>;
}

function resolvePreset(preset: unknown, index: number): ResolvedPreset {
  if (typeof preset === 'string') {
    if (preset !== 'default' && preset !== 'allin') throw bad(`presets[${index}]: unknown preset "${preset}" (the built-in presets are default and allin)`);
    return { name: preset, overrides: { ...BUILTIN_PRESETS[preset] } };
  }
  return { name: `custom${index}`, overrides: { ...validateOverrides(preset, `presets[${index}]`) } };
}

/** `value` is a known key although the default configuration has none (it is absent by default, VAL-007). */
const KEYS: readonly string[] = [...Object.keys(DEFAULT_MCTS2_CONFIG), 'value'];

/** `value` must be a model that `loadValueModel` returned: frozen, schema 1, a hash, and arrays of the feature count. Anything else is a construction error. */
function validateValue(value: unknown): ValueModel {
  const n = VALUE_FEATURE_NAMES.length;
  const m = value as Partial<Record<keyof ValueModel, unknown>> | null;
  const arrayOk = (a: unknown): boolean => Array.isArray(a) && a.length === n;
  const ok =
    typeof m === 'object' &&
    m !== null &&
    Object.isFrozen(m) &&
    m.schema === 1 &&
    typeof m.hash === 'string' &&
    arrayOk(m.mean) &&
    arrayOk(m.scale) &&
    arrayOk(m.weights) &&
    typeof m.bias === 'number';
  if (!ok) throw bad('value must be a model returned by loadValueModel (a frozen object with a hash), a path or a hash is resolved by the host');
  return value as ValueModel;
}

/** The full, validated configuration for `config` (an `undefined` entry takes the default), and its resolved presets. Throws a `RangeError` naming what is wrong. */
function resolveMcts2Config(config: unknown): { config: Mcts2Config; presets: ResolvedPreset[] } {
  if (!isRecord(config)) throw bad('the configuration must be an object');
  const unknown = Object.keys(config).filter((k) => !KEYS.includes(k));
  if (unknown.length > 0) throw bad(`unknown configuration key(s) ${unknown.map((k) => `"${k}"`).join(', ')} (known: ${KEYS.join(', ')})`);
  const given = <K extends keyof Mcts2Config>(key: K): Mcts2Config[K] => (config[key] === undefined ? DEFAULT_MCTS2_CONFIG[key] : (config[key] as Mcts2Config[K]));
  const presetList = given('presets');
  if (!Array.isArray(presetList)) throw bad('presets must be an array');
  if (presetList.length === 0) throw bad('presets must not be empty');
  const presets = presetList.map(resolvePreset);
  const base = { ...validateOverrides(given('base'), 'base') };
  const value = config['value'] === undefined ? undefined : validateValue(config['value']);
  const opponentTurns = given('opponentTurns');
  // R3's rule (a whole number >= 1); with a learned value 0 is allowed too: the rollout ends at the end of the own segment.
  const minOpponentTurns = value ? 0 : 1;
  if (!Number.isInteger(opponentTurns) || opponentTurns < minOpponentTurns) throw bad(`opponentTurns must be a whole number >= ${minOpponentTurns}, got ${opponentTurns}`);
  const resolved: Mcts2Config = {
    sims: given('sims'),
    presets: presetList.map((p) => (typeof p === 'string' ? p : { ...(p as object) })) as Mcts2Preset[],
    depthTurns: given('depthTurns'),
    opponentTurns,
    exploration: given('exploration'),
    base,
    ...(value ? { value } : {}),
  };
  // sims (0 or >= presets ** depthTurns), depthTurns and exploration: the rules of the UCB core.
  validateUcbConfig({ presetCount: presets.length, sims: resolved.sims, depthTurns: resolved.depthTurns, exploration: resolved.exploration });
  // A second own segment follows an opponent turn, so a rollout of depth 2 cannot end at the end of the first one.
  if (opponentTurns === 0 && resolved.depthTurns === 2) throw bad('opponentTurns 0 needs depthTurns 1 (the second own segment follows an opponent Player Turn)');
  return { config: resolved, presets };
}

const isAbort = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError';

export function makeMcts2Bot(config: Partial<Mcts2Config> = {}, runtime: Mcts2Runtime = {}): Mcts2Bot {
  const { config: cfg, presets } = resolveMcts2Config(config);
  const sliceMs = runtime.sliceMs ?? 30;
  createSlicer({ sliceMs }); // rejects a negative or NaN slice when the bot is built, not in the middle of a game
  const now = runtime.now ?? ((): number => performance.now());
  const rolloutOf = runtime.rollout ?? simulate;
  const baseParams = mergeParams2(cfg.base);
  const model = cfg.value;
  // The valuation of a rollout: only with a value is it given to the simulator, so without one the specs and the numbers are R3's.
  const valueFn = model ? (view: GameState, side: SideId, engine: Engine): number => evaluateLearned(view, side, engine, model) : undefined;
  const description = {
    sims: cfg.sims,
    presets: presets.map((p) => ({ name: p.name, overrides: { ...p.overrides } })),
    depthTurns: cfg.depthTurns,
    opponentTurns: cfg.opponentTurns,
    exploration: cfg.exploration,
    base: { ...baseParams },
    rolloutOpponent: 'Heuristic 2 at its default parameters, in the opposite seat',
    ...(model ? { value: { hash: model.hash, schema: model.schema } } : {}),
  };
  const hash = paramsHash(description);
  const searchable = cfg.sims > 0 && presets.length > 1;

  return {
    id: 'mcts2',
    name: 'Heuristic 2 with turn-level search',
    version: '0.1-wip',
    describe: () => ({ params: structuredClone(description), paramsHash: hash }),
    supports: () => true,
    start: async (init: BotInit): Promise<SearchSession> => {
      const stats = newSearchStats();
      const seat: SideId = init.side;
      const inScope = isSearchScenario(init.scenario.id);
      const basePolicy = createHeuristic2Policy(init, baseParams);
      // One policy per preset with overrides, built when first chosen; a preset without overrides plays as `base`.
      const policies = new Map<number, (req: BotChoose) => Action>();
      const policyOf = (index: number): ((req: BotChoose) => Action) => {
        if (Object.keys(presets[index]!.overrides).length === 0) return basePolicy;
        let p = policies.get(index);
        if (!p) {
          p = createHeuristic2Policy(init, mergeParams2({ ...cfg.base, ...presets[index]!.overrides }));
          policies.set(index, p);
        }
        return p;
      };
      // With one preset there is nothing to choose between: that preset plays the whole game, without a search (SRC-005).
      // With `sims` 0 nothing is searched and nothing is played but `base`.
      let active = cfg.sims > 0 && presets.length === 1 ? policyOf(0) : basePolicy;
      let searchedTurn: string | null = null;
      let searchIndex = 0;

      /** One search from `req.view`: the index of the chosen preset; `ran` is filled with the rollouts it completed. */
      async function search(req: BotChoose, ran: Ran): Promise<number> {
        const slicer = createSlicer({ sliceMs, now, signal: req.signal });
        const result = await ucbSearch(
          { presetCount: presets.length, sims: cfg.sims, depthTurns: cfg.depthTurns, exploration: cfg.exploration },
          async (path, rolloutIndex) => {
            const spec: RolloutSpec = {
              init,
              view: req.view,
              base: cfg.base,
              preset: presets[path[0]!]!.overrides,
              ...(path.length === 2 ? { preset2: presets[path[1]!]!.overrides } : {}),
              opponentTurns: cfg.opponentTurns,
              ...(valueFn ? { valueFn } : {}),
              searchIndex,
              rolloutIndex,
              ...(runtime.maxRolloutActions !== undefined ? { maxActions: runtime.maxRolloutActions } : {}),
            };
            const value = await rolloutOf(spec, { slicer, stats: ran.sim });
            ran.done++;
            return value;
          },
        );
        return result!.choice;
      }

      return {
        choose: async (req: BotChoose): Promise<Action> => {
          stats.decisions++;
          if (!inScope) {
            stats.fallbacks++;
            return basePolicy(req);
          }
          const turn = playerTurnOf(req.view);
          if (searchable && req.view.attacker === seat && turn !== searchedTurn) {
            const t0 = now();
            const ran: Ran = { done: 0, sim: { rollouts: 0, actions: 0, wallMs: 0, truncated: 0 } };
            try {
              const choice = await search(req, ran);
              stats.presetCounts[presets[choice]!.name] = (stats.presetCounts[presets[choice]!.name] ?? 0) + 1;
              active = policyOf(choice);
            } catch (error) {
              if (isAbort(error)) throw error;
              stats.swallowedErrors++;
              stats.lastError = error instanceof Error ? error.message : String(error);
              active = basePolicy;
            } finally {
              stats.wallMs += now() - t0;
            }
            // Only a search that ended (chose, or failed and was swallowed) is counted: an abort threw above and left no trace.
            stats.rollouts += ran.done;
            stats.truncatedRollouts += ran.sim.truncated;
            stats.searches++;
            searchIndex++;
            searchedTurn = turn;
          }
          return active(req);
        },
        dispose: () => {},
        stats: () => copySearchStats(stats),
      };
    },
  };
}
