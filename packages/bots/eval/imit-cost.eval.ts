/**
 * Per-decision timer of the imitation student (IMP-005, IME-003): replays the recorded games of a directory, takes decisions with more than one legal
 * action of the five calibration scenarios and times, on the SAME decisions, the featurisation and the scoring of one decision of the bot. One process,
 * one thread, no workers: run it ALONE on a quiet machine (the numbers are wall time), from `packages/bots`, in the background:
 *   COST_DIR=<records dir> COST_MODEL=<model.json> COST_OUT=<samples.json> \
 *     nice -n 10 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/imit-cost.eval.ts
 * The samples file is the input of the RL repo's `arena imitation-cost --decision-samples`.
 *
 * Env (defaults in brackets):
 *   COST_DIR      directory with the `games-*.jsonl.gz` records (the games of the cost pass, or of any run with --record actions)   [required]
 *   COST_MODEL    the model JSON of the student (`model.json` of the trainer), loaded with `loadImitationModel`                    [required]
 *   COST_OUT      the samples JSON                                                                                                   [required]
 *   PER_SCENARIO  decisions per scenario, spread evenly over the available ones                                                      [200]
 *   CALLS         timed calls per decision (each call times both parts)                                                              [5]
 *   WARMUP        untimed calls, on the first decision of each scenario, before its timed calls                                     [5]
 * A scenario without any decision fails the run.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { dirname } from 'node:path';
import { it } from 'vitest';
import { loadImitationModel } from '../src/imitation';
import { readRecordsListing } from './value-extract';
import { COST_SCENARIOS, parseCount } from './value-cost';
import { buildDecisionCostOutput, collectDecisionPositions, decisionKinds, sampleDecisionCosts } from './imit-cost';

const required = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
};
const DIR = required('COST_DIR');
const MODEL = required('COST_MODEL');
const OUT = required('COST_OUT');
const PER_SCENARIO = parseCount('PER_SCENARIO', process.env.PER_SCENARIO, 200, 1);
const CALLS = parseCount('CALLS', process.env.CALLS, 5, 1);
const WARMUP = parseCount('WARMUP', process.env.WARMUP, 5, 0);

it('times the featurisation and the scoring of one decision on decisions of the recorded games', () => {
  const model = loadImitationModel(JSON.parse(readFileSync(MODEL, 'utf8')));
  const enginePin = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const files: string[] = []; // records() is called twice; the list is reset each time, so it ends as the files of one full read
  const { positions, found, source } = collectDecisionPositions(() => {
    files.length = 0;
    return readRecordsListing(DIR, files);
  }, PER_SCENARIO);
  console.log(`decisions found: ${JSON.stringify(found)}`);
  const empty = COST_SCENARIOS.filter((id) => positions[id]!.length === 0);
  if (empty.length > 0) throw new Error(`no decision found in ${empty.join(', ')} (records in ${DIR})`);

  const loadavgBefore = loadavg();
  const samples = sampleDecisionCosts(positions, decisionKinds(model), { calls: CALLS, warmup: WARMUP }, () => performance.now());
  const loadavgAfter = loadavg();

  const out = buildDecisionCostOutput({
    enginePin,
    modelHash: model.hash,
    loadavgBefore,
    loadavgAfter,
    config: { perScenario: PER_SCENARIO, calls: CALLS, warmup: WARMUP },
    source: { dir: DIR, files: [...files], games: source.games, seedPrefixes: source.seedPrefixes },
    positions: Object.fromEntries(COST_SCENARIOS.map((id) => [id, positions[id]!.length])),
    samples,
  });
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(out));
  console.log(`wrote ${OUT}: ${JSON.stringify(out.positions)}, load ${loadavgBefore.map((x) => x.toFixed(2))} -> ${loadavgAfter.map((x) => x.toFixed(2))}`);
});
