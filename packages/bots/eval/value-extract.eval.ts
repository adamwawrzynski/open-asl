/**
 * Replay extractor for the learned state value (VAL-004): replays the recorded arena games of a directory with the engine
 * and writes the rows the trainer (RL repo) consumes: one row per Player Turn end (features + whether the attacker won).
 * Read-only on the records. One process, no workers. Run from `packages/bots`, in the background:
 *   VALUE_DIR=<records dir> VALUE_OUT=<rows.json> nice -n 10 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/value-extract.eval.ts
 *
 * Env (defaults in brackets):
 *   VALUE_DIR  directory with the `games-*.jsonl.gz` records   [required]
 *   VALUE_OUT  rows JSON ({ featureNames, rows, excluded: { noWinner, finished, skipped }, games, clusters, source })   [required]
 *   LIMIT      replay only the first N games (records in file order; timing sample)   [0 = all]
 */
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { it } from 'vitest';
import { readRecords } from './gate-extract';
import type { GateRecord } from './gate-extract';
import { buildValueOutput } from './value-extract';

const required = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
};
const DIR = required('VALUE_DIR');
const OUT = required('VALUE_OUT');
const LIMIT = Number(process.env.LIMIT || '0');

it('extracts the value rows from the recorded games', () => {
  const started = performance.now();
  const files = readdirSync(DIR)
    .filter((f) => /^games-.*\.jsonl\.gz$/.test(f))
    .sort();
  let read = 0;
  const all = (function* (): Generator<GateRecord> {
    for (const r of readRecords(DIR)) {
      read++;
      yield r;
    }
  })();
  const out = buildValueOutput(all, { dir: DIR, files }, LIMIT);

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(out));
  const rowsPerScenario: Record<string, number> = {};
  for (const r of out.rows) rowsPerScenario[r.scenario] = (rowsPerScenario[r.scenario] ?? 0) + 1;
  console.log(
    JSON.stringify(
      {
        out: OUT,
        recordsRead: read,
        gamesReplayed: out.games,
        rows: out.rows.length,
        clusters: out.clusters,
        excluded: out.excluded,
        rowsPerScenario,
        wallSeconds: Number(((performance.now() - started) / 1000).toFixed(1)),
      },
      null,
      2,
    ),
  );
});
