/**
 * Per-decision featurisation sampler of R5b (IMF-004): replays the recorded games of the R5 data play (`r5trn`), draws 2000 decisions by a fixed seed from the
 * TRAIN split of the dataset and times the featurisation of one decision (context plus every candidate) with schema 2 and schema 1 on cold views. One process,
 * one thread, no workers: run it ALONE on a quiet machine (the numbers are wall time), from `packages/bots`, in the background, from the fork worktree:
 *   COST_DIR=<r5trn records dir> COST_MANIFEST=<dataset manifest.json> COST_OUT=<featcost-samples.json> \
 *     nice -n 10 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/featcost.eval.ts
 * The samples file is the input of the RL repo's `arena imitation-featcost --samples`. It reads no validation or test game: a record whose cluster is not in the
 * train split is skipped before the replay. It is NOT part of the normal test run (the eval config only).
 *
 * Env (defaults in brackets):
 *   COST_DIR       directory with the `games-*.jsonl.gz` records of the data play the dataset was extracted from                       [required]
 *   COST_MANIFEST  the `manifest.json` of that dataset (any feature schema): the teacher seat, the seed prefixes, the size of the train split  [required]
 *   COST_OUT       the samples JSON                                                                                                      [required]
 *   COST_DECISIONS decisions drawn from the train split                                                                                  [2000]
 *   COST_SEED      the seed of the draw                                                                                                  [imf004-featcost]
 *   CALLS          timed calls per decision and schema (the decision's time is their median)                                              [1]
 *   WARMUP         untimed calls (both schemas) on the first drawn decision before any timing                                            [30]
 *   COST_PILOT     1: a PILOT on a few games: the train decisions are counted first (a second pass) and the count is NOT checked against the
 *                  manifest; the output says so and `arena imitation-featcost` refuses it without --pilot (NOT the IMF-004 measurement)    [off]
 * The measurement run (no COST_PILOT) draws from the train count of the manifest in a single pass and stops, writing nothing, when the pass counts another number
 * of train decisions (the records are not those of the dataset, or the replay differs).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { it } from 'vitest';
import { readDecisionRecords } from './decision-extract';
import type { DecisionRecord, TeacherId } from './decision-extract';
import { FEATCOST_DECISIONS, FEATCOST_SEED, REAL_FEATURISERS, buildFeatcostOutput, drawIndices, runFeatcostPass, timeDecisionCosts } from './featcost';
import type { FeatcostRow } from './featcost';
import { parseCount, seedPrefix } from './value-cost';

const required = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
};
const DIR = resolve(required('COST_DIR'));
const MANIFEST = resolve(required('COST_MANIFEST'));
const OUT = resolve(required('COST_OUT'));
const DECISIONS = parseCount('COST_DECISIONS', process.env.COST_DECISIONS, FEATCOST_DECISIONS, 1);
const SEED = process.env.COST_SEED ?? FEATCOST_SEED;
const CALLS = parseCount('CALLS', process.env.CALLS, 1, 1);
const WARMUP = parseCount('WARMUP', process.env.WARMUP, 30, 0);
const PILOT = process.env.COST_PILOT === '1';

interface ManifestPart {
  teacher: TeacherId;
  seedPrefixes: string[];
  counts: { perSplit: { train: { samples: number } } };
}

it('times the featurisation of one decision with schema 2 and schema 1 on decisions drawn from the train split of the recorded games', () => {
  const manifestBytes = readFileSync(MANIFEST);
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as ManifestPart;
  const teacher: TeacherId = { id: manifest.teacher.id, paramsHash: manifest.teacher.paramsHash };
  const trainSamples = manifest.counts.perSplit.train.samples;
  const prefixes = new Set(manifest.seedPrefixes);
  const files = readdirSync(DIR)
    .filter((f) => /^games-\d+\.jsonl\.gz$/.test(f))
    .sort();
  if (files.length === 0) throw new Error(`no games-*.jsonl.gz in ${DIR}`);
  const records = function* (): Generator<DecisionRecord> {
    for (const f of files) {
      for (const rec of readDecisionRecords(join(DIR, f))) {
        if (!prefixes.has(seedPrefix(rec.seed))) throw new Error(`record ${rec.key} has seed ${rec.seed}: not of the seed families of the dataset (${[...prefixes].join(', ')})`);
        yield rec;
      }
    }
  };
  const enginePin = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  let total = trainSamples;
  if (PILOT) {
    total = runFeatcostPass(records(), { teacher, draw: null }, () => {}).total;
    console.log(`pilot: ${total} train decisions in the records of ${DIR}`);
  }
  const draw = new Set(drawIndices(total, DECISIONS, SEED));
  const rows: FeatcostRow[] = [];
  let warmed = false;
  const loadavgBefore = loadavg();
  const pass = runFeatcostPass(records(), { teacher, draw }, (positions) => {
    for (const p of positions) {
      if (!warmed) {
        warmed = true;
        for (let i = 0; i < WARMUP; i++) timeDecisionCosts(p, REAL_FEATURISERS, { calls: 1 }, () => 0);
      }
      const t = timeDecisionCosts(p, REAL_FEATURISERS, { calls: CALLS }, () => performance.now());
      rows.push({ scenario: p.scenario, game: p.game, candidates: p.legal.length, ms2: t.ms2, ms1: t.ms1 });
    }
    if (rows.length % 200 < positions.length) console.log(`${rows.length} of ${draw.size} decisions timed`);
  });
  const loadavgAfter = loadavg();
  if (!PILOT && pass.total !== trainSamples) {
    throw new Error(`the pass counted ${pass.total} train decisions, the manifest ${MANIFEST} has ${trainSamples}: the records are not those the dataset was extracted from (or the replay differs); nothing written`);
  }
  if (rows.length !== draw.size) throw new Error(`${rows.length} decisions timed, ${draw.size} drawn: nothing written`);

  const out = buildFeatcostOutput({
    enginePin,
    loadavgBefore,
    loadavgAfter,
    config: { decisions: rows.length, seed: SEED, calls: CALLS, warmup: WARMUP },
    source: {
      dir: DIR,
      files,
      gamesSeen: pass.games.seen,
      gamesUsed: pass.games.used,
      trainDecisions: pass.total,
      seedPrefixes: [...prefixes].sort(),
      manifest: { path: MANIFEST, sha256: createHash('sha256').update(manifestBytes).digest('hex'), trainSamples, teacher },
      pilot: PILOT,
    },
    rows,
  });
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(out));
  console.log(`wrote ${OUT}: ${rows.length} decisions of ${pass.total} train decisions (${pass.games.used} of ${pass.games.train} train games used, ${pass.games.seen} read), load ${loadavgBefore.map((x) => x.toFixed(2))} -> ${loadavgAfter.map((x) => x.toFixed(2))}`);
});
