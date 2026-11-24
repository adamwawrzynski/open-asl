/**
 * Position sampler for the cost of the learned value (VEX-003): replays the recorded `r4trn` games of a directory, takes
 * positions of the five calibration scenarios and times `evaluate`, `evaluateLearned`, `valueFeatures` and one rollout on the
 * SAME positions. One process, one thread, no workers: run it ALONE on a quiet machine (the numbers are wall time), from
 * `packages/bots`, in the background:
 *   COST_DIR=<records dir> COST_MODEL=<model.json> COST_OUT=<samples.json> \
 *     nice -n 10 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/value-cost.eval.ts
 * The samples file is the input of the RL repo's `arena value-cost-report`.
 *
 * Env (defaults in brackets):
 *   COST_DIR      directory with the `games-*.jsonl.gz` records (the `r4trn` games)   [required]
 *   COST_MODEL    the model JSON (VAL-003), loaded with `loadValueModel`              [required]
 *   COST_OUT      the samples JSON                                                     [required]
 *   PER_SCENARIO  positions per scenario, spread evenly over the available ones        [40]
 *   CALLS         timed calls per position and kind (the rollout is timed once)        [5]
 *   WARMUP        untimed calls per kind, on the first position of each scenario, before its timed calls   [5]
 * A scenario without any position, or a kind that throws, fails the run.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadavg } from 'node:os';
import { it } from 'vitest';
import { loadValueModel } from '../src/search/value';
import { readRecordsListing } from './value-extract';
import { COST_SCENARIOS, buildCostOutput, collectCostPositions, costKinds, parseCount, sampleCosts } from './value-cost';

const required = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
};
const DIR = required('COST_DIR');
const MODEL = required('COST_MODEL');
const OUT = required('COST_OUT');
const PER_SCENARIO = parseCount('PER_SCENARIO', process.env.PER_SCENARIO, 40, 1);
const CALLS = parseCount('CALLS', process.env.CALLS, 5, 1);
const WARMUP = parseCount('WARMUP', process.env.WARMUP, 5, 0);

it('times the value and the rollout on positions of the recorded games', async () => {
  const model = loadValueModel(JSON.parse(readFileSync(MODEL, 'utf8')));
  const enginePin = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const files: string[] = []; // records() is called twice; the list is reset each time, so it ends as the files of one full read
  const { positions, found, source } = collectCostPositions(() => {
    files.length = 0;
    return readRecordsListing(DIR, files);
  }, PER_SCENARIO);
  console.log(`positions found: ${JSON.stringify(found)}`);
  const empty = COST_SCENARIOS.filter((id) => positions[id]!.length === 0);
  if (empty.length > 0) throw new Error(`no position found in ${empty.join(', ')} (records in ${DIR})`);

  const loadavgBefore = loadavg();
  const samples = await sampleCosts(positions, costKinds(model, CALLS), WARMUP, () => performance.now());
  const loadavgAfter = loadavg();

  const out = buildCostOutput({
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
