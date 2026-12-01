/**
 * Position sampler for the cost of the learned value (VEX-003): the pure parts. It takes positions from recorded arena games
 * (the same verified replay and the same observation point as the value extractor: the first state of a Player Turn after the
 * previous one ended, the attacker's redacted view, never a finished position), spreads a fixed number of them evenly per
 * scenario, and times, on the SAME positions in the same order, `evaluate`, `evaluateLearned`, `valueFeatures` alone and one
 * rollout of the default preset (as `mcts2`'s default configuration runs it: `opponentTurns` 1, valued by `evaluate`).
 * Time is read from an injectable clock. The runner is `value-cost.eval.ts`.
 *
 * Only Player Turns of the scenario attacker are observed: a rollout starts in a Player Turn of its seat, and `mcts2` searches
 * only at the first decision of its own Player Turns (VEX-004 plays the attacker seat).
 */
import { scenarioById } from '@asl/content';
import { MIRROR } from '@asl/engine';
import type { Engine, GameState, SideId } from '@asl/engine';
import { redactState } from '@asl/rules';
import type { BotInit } from '../src/types';
import { evaluate } from '../src/search/eval';
import { rollout } from '../src/search/sim';
import { BUILTIN_PRESETS } from '../src/search/mcts';
import { evaluateLearned, valueFeatures } from '../src/search/value';
import type { ValueModel } from '../src/search/value';
import { PlayerTurnTracker, replayVerified } from './gate-extract';
import type { GateRecord } from './gate-extract';

/** The five calibration scenarios of SEA-003 (VEX-003). */
export const COST_SCENARIOS = ['sk-s7', 'sk-s28', 'lma-6', 'lma-8', 'demo-crossroads'] as const;

/** The kinds timed per position, in the order they appear in the output. */
export const COST_KEYS = ['evaluate', 'learned', 'features', 'rollout'] as const;
export type CostKey = (typeof COST_KEYS)[number];

/** Bots whose games say nothing about play of a decided bot (VAL-004), as in the value extractor. */
const UNDECIDED_BOTS: ReadonlySet<string> = new Set(['random', 'pass']);

export type Clock = () => number;

/** An env count: empty or missing is `def`; otherwise a whole number of at least `min`, else an error naming the variable. */
export function parseCount(name: string, raw: string | undefined, def: number, min: number): number {
  if (raw === undefined || raw === '') return def;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a whole number, got ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (n < min) throw new Error(`${name} must be >= ${min}, got ${n}`);
  return n;
}

/**
 * The indices of `wanted` positions taken from `n`, evenly spaced over the list in order: `floor(i * n / wanted)` for
 * `i` in `0..wanted-1`; all of them (`0..n-1`) when `n <= wanted`.
 */
export function spreadIndices(n: number, wanted: number): number[] {
  if (!Number.isInteger(wanted) || wanted < 1) throw new RangeError(`the number of positions wanted must be a positive integer, got ${wanted}`);
  if (n <= wanted) return Array.from({ length: n }, (_, i) => i);
  return Array.from({ length: wanted }, (_, i) => Math.floor((i * n) / wanted));
}

/** `warmup` untimed calls, then `calls` calls each timed on its own with `clock` (ms); returns the `calls` samples. */
export function timeCalls(fn: () => unknown, calls: number, warmup: number, clock: Clock): number[] {
  for (let i = 0; i < warmup; i++) fn();
  const samples: number[] = [];
  for (let i = 0; i < calls; i++) {
    const t0 = clock();
    fn();
    samples.push(clock() - t0);
  }
  return samples;
}

/** `timeCalls` for a call that returns a promise: the timing covers the whole awaited call. */
export async function timeCallsAsync(fn: () => unknown, calls: number, warmup: number, clock: Clock): Promise<number[]> {
  for (let i = 0; i < warmup; i++) await fn();
  const samples: number[] = [];
  for (let i = 0; i < calls; i++) {
    const t0 = clock();
    await fn();
    samples.push(clock() - t0);
  }
  return samples;
}

/** One position: everything a kind needs. */
export interface CostPosition {
  scenario: string;
  /** The record's `key`. */
  game: string;
  /** The number (1-based) of the Player Turn that begins at this position. */
  turn: number;
  attacker: SideId;
  engine: Engine;
  /** The attacker's redacted view. */
  view: GameState;
  /** What a rollout of the attacker's seat needs (match seed = the record's seed). */
  init: BotInit;
}

export interface CostPositions {
  /** Keys: the five `COST_SCENARIOS` in their order (an empty list when none was found); at most `perScenario` positions each. */
  positions: Record<string, CostPosition[]>;
  /** The number of positions available per scenario (not capped). */
  found: Record<string, number>;
  /** The games that contributed at least one chosen position (replay verified), and the sorted distinct prefixes of their seeds. */
  source: { games: number; seedPrefixes: string[] };
}

/** The text of a record's seed before its first `-` (the whole seed without one), a mirror suffix ignored: `r4trn-12` is `r4trn`. */
export function seedPrefix(seed: string): string {
  const base = seed.endsWith(MIRROR) ? seed.slice(0, -MIRROR.length) : seed;
  const dash = base.indexOf('-');
  return dash < 0 ? base : base.slice(0, dash);
}

const usable = (rec: GateRecord): boolean =>
  (COST_SCENARIOS as readonly string[]).includes(rec.scenarioId) &&
  !rec.capped &&
  !!rec.result &&
  rec.result.winner !== null &&
  rec.result.winner !== undefined &&
  !Object.values(rec.bots).some((b) => UNDECIDED_BOTS.has(b.id));

/** The indices (among the record's positions) it yields, as it replays: calls `visit(k, view, engine, attacker)` at each position. */
function replayPositions(
  rec: GateRecord,
  visit: (index: number, ctx: { engine: Engine; state: GameState; attacker: SideId; turn: number }) => void,
): { count: number; skipped: string | null } {
  const tracker = new PlayerTurnTracker();
  let count = 0;
  const skipped = replayVerified(rec, ({ engine, state, attacker }) => {
    tracker.update(state);
    const ended = tracker.endedTurn;
    if (ended === null || state.result || state.attacker !== attacker) return;
    visit(count++, { engine, state, attacker, turn: ended + 1 });
  });
  return { count, skipped };
}

/**
 * The positions of the records of `records()`, per scenario: for each usable record (a decided search record of one of the five
 * scenarios, replay verified), the positions in record order; then `perScenario` of them spread with `spreadIndices` over the
 * scenario's whole list (records in the order given). `records` is called twice (a counting pass, then a collecting pass that
 * replays only the records holding a chosen position), so that views are kept only for the chosen ones.
 */
export function collectCostPositions(records: () => Iterable<GateRecord>, perScenario: number): CostPositions {
  const counts = new Map<string, number[]>(); // scenario -> positions per usable record, in record order
  for (const rec of records()) {
    if (!usable(rec)) continue;
    const { count, skipped } = replayPositions(rec, () => {});
    const list = counts.get(rec.scenarioId) ?? [];
    list.push(skipped === null ? count : -1); // an unusable record keeps its slot (-1) so the second pass walks the same list
    counts.set(rec.scenarioId, list);
  }

  const wanted = new Map<string, Set<number>>(); // scenario -> chosen global indices
  const found: Record<string, number> = {};
  for (const id of COST_SCENARIOS) {
    const total = (counts.get(id) ?? []).reduce((a, n) => a + Math.max(n, 0), 0);
    found[id] = total;
    wanted.set(id, new Set(spreadIndices(total, perScenario)));
  }

  const positions: Record<string, CostPosition[]> = Object.fromEntries(COST_SCENARIOS.map((id) => [id, [] as CostPosition[]]));
  let games = 0;
  const prefixes = new Set<string>();
  const offsets = new Map<string, number>(); // scenario -> positions of the records walked so far
  const slots = new Map<string, number>(); // scenario -> usable records walked so far
  for (const rec of records()) {
    if (!usable(rec)) continue;
    const id = rec.scenarioId;
    const slot = slots.get(id) ?? 0;
    slots.set(id, slot + 1);
    const n = counts.get(id)![slot]!;
    if (n < 0) continue;
    const offset = offsets.get(id) ?? 0;
    offsets.set(id, offset + n);
    const choose = wanted.get(id)!;
    let any = false;
    for (let k = 0; k < n && !any; k++) any = choose.has(offset + k);
    if (!any) continue;
    games++;
    prefixes.add(seedPrefix(rec.seed));
    const scenario = scenarioById(id)!;
    // The match seed of the rollouts is the one the arena plays the game on (`gameSeed`: the mirrored variant has the suffix).
    const matchSeed = rec.mirror ? rec.seed + MIRROR : rec.seed;
    replayPositions(rec, (k, { engine, state, attacker, turn }) => {
      if (!choose.has(offset + k)) return;
      positions[id]!.push({
        scenario: id,
        game: rec.key,
        turn,
        attacker,
        engine,
        view: redactState(engine, state, attacker),
        init: { scenario, side: attacker, engine, seed: matchSeed },
      });
    });
  }
  return { positions, found, source: { games, seedPrefixes: [...prefixes].sort() } };
}

/** A timed kind: `run` is ONE call at a position; `calls` timed calls per position. */
export interface CostKind<P> {
  key: CostKey;
  calls: number;
  run: (position: P) => unknown;
}

/** The four kinds of VEX-003 for `model`; `calls` timed calls per position for the three values, one for the rollout. */
export function costKinds(model: ValueModel, calls: number): CostKind<CostPosition>[] {
  return [
    { key: 'evaluate', calls, run: (p) => evaluate(p.view, p.attacker, p.engine) },
    { key: 'learned', calls, run: (p) => evaluateLearned(p.view, p.attacker, p.engine, model) },
    { key: 'features', calls, run: (p) => valueFeatures(p.view, p.attacker, p.engine) },
    {
      key: 'rollout',
      calls: 1,
      // As `mcts2`'s default configuration builds it: the default preset, `base` empty, `opponentTurns` 1, valued by `evaluate`;
      // search index 0 and rollout index 0; `sliceMs` 0 as the arena builds the bot (never yields).
      run: (p) =>
        rollout(
          { init: p.init, view: p.view, base: {}, preset: { ...BUILTIN_PRESETS.default }, opponentTurns: 1, searchIndex: 0, rolloutIndex: 0 },
          { sliceMs: 0 },
        ),
    },
  ];
}

export type KindSamples = Record<CostKey, number[]>;

/**
 * Times every kind at every position of every scenario, scenario by scenario, position by position, kinds in the order given.
 * Before the timed calls of each scenario, each kind is warmed up with `warmup` untimed calls on that scenario's first position. A kind that
 * throws, in the warmup or timed, fails the run with an error naming the kind, the scenario and the position.
 */
export async function sampleCosts<P>(positions: Record<string, P[]>, kinds: readonly CostKind<P>[], warmup: number, clock: Clock): Promise<Record<string, KindSamples>> {
  const fail = (kind: CostKind<P>, scenario: string, index: number, error: unknown): never => {
    throw new Error(`value-cost: kind "${kind.key}" threw at ${scenario} position ${index}: ${error instanceof Error ? error.message : String(error)}`);
  };
  const out: Record<string, KindSamples> = {};
  for (const [scenario, list] of Object.entries(positions)) {
    const samples = Object.fromEntries(COST_KEYS.map((k) => [k, [] as number[]])) as KindSamples;
    if (list.length > 0) {
      for (const kind of kinds) {
        try {
          await timeCallsAsync(() => kind.run(list[0]!), 0, warmup, clock);
        } catch (error) {
          fail(kind, scenario, 0, error);
        }
      }
    }
    for (let i = 0; i < list.length; i++) {
      for (const kind of kinds) {
        try {
          samples[kind.key].push(...(await timeCallsAsync(() => kind.run(list[i]!), kind.calls, 0, clock)));
        } catch (error) {
          fail(kind, scenario, i, error);
        }
      }
    }
    out[scenario] = samples;
  }
  return out;
}

/** The samples file of the sampler, the input of the RL repo's `arena value-cost-report`. */
export interface CostOutput {
  schema: 1;
  enginePin: string;
  modelHash: string;
  loadavgBefore: number[];
  loadavgAfter: number[];
  config: { perScenario: number; calls: number; warmup: number };
  /** Where the positions come from: the records directory, the files actually read, the games that gave a position, their seed prefixes. */
  source: { dir: string; files: string[]; games: number; seedPrefixes: string[] };
  /** Positions timed per scenario. */
  positions: Record<string, number>;
  samples: Record<string, KindSamples>;
}

/** The output object with its fixed key order. */
export function buildCostOutput(parts: Omit<CostOutput, 'schema'>): CostOutput {
  return {
    schema: 1,
    enginePin: parts.enginePin,
    modelHash: parts.modelHash,
    loadavgBefore: [...parts.loadavgBefore],
    loadavgAfter: [...parts.loadavgAfter],
    config: { perScenario: parts.config.perScenario, calls: parts.config.calls, warmup: parts.config.warmup },
    source: { dir: parts.source.dir, files: [...parts.source.files], games: parts.source.games, seedPrefixes: [...parts.source.seedPrefixes] },
    positions: { ...parts.positions },
    samples: parts.samples,
  };
}
