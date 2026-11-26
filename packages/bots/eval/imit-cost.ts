/**
 * Per-decision timer of the imitation student (IMP-005): the pure parts. It takes decisions from recorded arena games (the verified replay of
 * the gate, value and decision extractors), spreads a fixed number of them evenly per scenario, and times, on the SAME positions in the same
 * order, the two parts of one decision of the bot: FEATURISATION (`contextFeatures` and one `candidateFeatures` per legal action) and SCORING
 * (`scoreCandidates` on those features). Time is read from an injectable clock. The runner is `imit-cost.eval.ts`; its samples file is the input
 * of the RL repo's `arena imitation-cost` (IME-003).
 *
 * A position is a decision with MORE THAN ONE legal action of either seat: a forced decision is answered by the bot without featurising or
 * scoring (IMP-004), so it costs nothing to time. The legal list comes from the TRUE state, the view is the deciding side's redacted view, as in
 * the bot.
 */
import { scenarioById } from '@asl/content';
import type { Action, Engine, GameState, SideId } from '@asl/engine';
import { redactState } from '@asl/rules';
import { candidateFeatures, contextFeatures, scoreCandidates } from '../src/imitation';
import type { CandidateFeatures, ImitationModel } from '../src/imitation';
import { replayVerified } from './gate-extract';
import type { GateRecord } from './gate-extract';
import { COST_SCENARIOS, seedPrefix, spreadIndices } from './value-cost';
import type { Clock } from './value-cost';

/** The two parts that are timed per decision, in the order they appear in the output. */
export const DECISION_KEYS = ['featurise', 'score'] as const;
export type DecisionKey = (typeof DECISION_KEYS)[number];

/** One decision of a recorded game. */
export interface DecisionPosition {
  scenario: string;
  /** The record's `key`. */
  game: string;
  /** The side that decides. */
  side: SideId;
  engine: Engine;
  /** The deciding side's redacted view. */
  view: GameState;
  /** The legal actions of the true state (more than one). */
  legal: Action[];
}

export interface DecisionPositions {
  /** Keys: the five `COST_SCENARIOS` in their order (an empty list when none was found); at most `perScenario` positions each. */
  positions: Record<string, DecisionPosition[]>;
  /** The number of decisions available per scenario (not capped). */
  found: Record<string, number>;
  /** The games that contributed at least one chosen position (replay verified), and the sorted distinct prefixes of their seeds. */
  source: { games: number; seedPrefixes: string[] };
}

/** Calls `visit(k, position)` for the k-th decision (0-based, among those with more than one legal action) of a verified replay of `rec`. */
function replayDecisions(rec: GateRecord, visit: (k: number, ctx: { engine: Engine; state: GameState; side: SideId; legal: Action[] }) => void): { count: number; skipped: string | null } {
  let index = -1; // replayVerified observes the state before action `index`, then the final state
  let count = 0;
  const skipped = replayVerified(rec, ({ engine, state }) => {
    index++;
    const action = rec.actions[index];
    if (action === undefined) return;
    const legal = engine.legalActions(state, action.side);
    if (legal.length < 2) return;
    visit(count++, { engine, state, side: action.side, legal });
  });
  return { count, skipped };
}

/**
 * The decisions of the records of `records()`, per scenario: for each record of one of the five scenarios whose replay verifies, the decisions with
 * more than one legal action in record order; then `perScenario` of them spread with `spreadIndices` over the scenario's whole list (records in the
 * order given). `records` is called twice (a counting pass, then a collecting pass that replays only the records holding a chosen position), so that
 * views are kept only for the chosen ones.
 */
export function collectDecisionPositions(records: () => Iterable<GateRecord>, perScenario: number): DecisionPositions {
  const inScope = (rec: GateRecord): boolean => (COST_SCENARIOS as readonly string[]).includes(rec.scenarioId);
  const counts = new Map<string, number[]>(); // scenario -> decisions per record, in record order (-1: the replay does not verify)
  for (const rec of records()) {
    if (!inScope(rec)) continue;
    const { count, skipped } = replayDecisions(rec, () => {});
    const list = counts.get(rec.scenarioId) ?? [];
    list.push(skipped === null ? count : -1);
    counts.set(rec.scenarioId, list);
  }

  const wanted = new Map<string, Set<number>>();
  const found: Record<string, number> = {};
  for (const id of COST_SCENARIOS) {
    const total = (counts.get(id) ?? []).reduce((a, n) => a + Math.max(n, 0), 0);
    found[id] = total;
    wanted.set(id, new Set(spreadIndices(total, perScenario)));
  }

  const positions: Record<string, DecisionPosition[]> = Object.fromEntries(COST_SCENARIOS.map((id) => [id, [] as DecisionPosition[]]));
  let games = 0;
  const prefixes = new Set<string>();
  const offsets = new Map<string, number>();
  const slots = new Map<string, number>();
  for (const rec of records()) {
    if (!inScope(rec)) continue;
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
    replayDecisions(rec, (k, { engine, state, side, legal }) => {
      if (!choose.has(offset + k)) return;
      positions[id]!.push({ scenario: id, game: rec.key, side, engine, view: redactState(engine, state, side), legal });
    });
  }
  return { positions, found, source: { games, seedPrefixes: [...prefixes].sort() } };
}

/** The features of one decision, as the bot computes them. */
export interface DecisionFeatures {
  context: number[];
  candidates: CandidateFeatures[];
}

/** The two timed parts of one decision; `score` receives the features of the same call. */
export interface DecisionKinds<P> {
  featurise: (position: P) => DecisionFeatures;
  score: (position: P, features: DecisionFeatures) => number[];
}

/** The two parts for `model`, exactly what `makeImitationBot` does for one decision of a search scenario (IMP-004). */
export function decisionKinds(model: ImitationModel): DecisionKinds<DecisionPosition> {
  return {
    featurise: (p) => ({
      context: contextFeatures(p.view, p.side, p.engine),
      candidates: p.legal.map((a) => candidateFeatures(p.view, a, p.side, p.engine)),
    }),
    score: (_p, f) => scoreCandidates(f.context, f.candidates, model),
  };
}

const named = (key: DecisionKey, error: unknown): Error => new Error(`imit-cost: part "${key}" threw: ${error instanceof Error ? error.message : String(error)}`);

/** ONE call of both parts on `position`, each timed with `clock` (ms): the featurisation, then the scoring of those features. */
export function timeDecision<P>(position: P, kinds: DecisionKinds<P>, clock: Clock): { featuriseMs: number; scoreMs: number } {
  const t0 = clock();
  let features: DecisionFeatures;
  try {
    features = kinds.featurise(position);
  } catch (e) {
    throw named('featurise', e);
  }
  const t1 = clock();
  try {
    kinds.score(position, features);
  } catch (e) {
    throw named('score', e);
  }
  const t2 = clock();
  return { featuriseMs: t1 - t0, scoreMs: t2 - t1 };
}

export type PartSamples = Record<DecisionKey, number[]>;

/**
 * Times every position of every scenario, scenario by scenario, position by position: `calls` timed calls of both parts per position (each call
 * is one sample of each part). Before the timed calls of each scenario, both parts are warmed up with `warmup` untimed calls on that scenario's
 * first position. A throw names the part, the scenario and the position.
 */
export function sampleDecisionCosts<P>(positions: Record<string, P[]>, kinds: DecisionKinds<P>, opts: { calls: number; warmup: number }, clock: Clock): Record<string, PartSamples> {
  const out: Record<string, PartSamples> = {};
  for (const [scenario, list] of Object.entries(positions)) {
    const samples: PartSamples = { featurise: [], score: [] };
    const at = (index: number, f: () => void): void => {
      try {
        f();
      } catch (e) {
        throw new Error(`${(e as Error).message} (scenario ${scenario}, position ${index})`);
      }
    };
    if (list.length > 0) {
      for (let i = 0; i < opts.warmup; i++) at(0, () => timeDecision(list[0]!, kinds, () => 0));
    }
    list.forEach((p, index) => {
      for (let i = 0; i < opts.calls; i++) {
        at(index, () => {
          const t = timeDecision(p, kinds, clock);
          samples.featurise.push(t.featuriseMs);
          samples.score.push(t.scoreMs);
        });
      }
    });
    out[scenario] = samples;
  }
  return out;
}

/** The samples file of the sampler, the input of the RL repo's `arena imitation-cost`. */
export interface DecisionCostOutput {
  schema: 1;
  kind: 'imit-decision-cost';
  enginePin: string;
  modelHash: string;
  loadavgBefore: number[];
  loadavgAfter: number[];
  config: { perScenario: number; calls: number; warmup: number };
  /** Where the positions come from: the records directory, the files actually read, the games that gave a position, their seed prefixes. */
  source: { dir: string; files: string[]; games: number; seedPrefixes: string[] };
  /** Decisions timed per scenario. */
  positions: Record<string, number>;
  samples: Record<string, PartSamples>;
}

/** The output object with its fixed key order. */
export function buildDecisionCostOutput(parts: Omit<DecisionCostOutput, 'schema' | 'kind'>): DecisionCostOutput {
  return {
    schema: 1,
    kind: 'imit-decision-cost',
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
