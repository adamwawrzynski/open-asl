/**
 * Replay extractor for the learned state value (VAL-004): replays the recorded arena games of a directory with the engine
 * and writes the rows the trainer (RL repo) consumes: one row per Player Turn end (features + whether the attacker won).
 * Read-only on the records. One process, no workers. Run from `packages/bots`, in the background:
 *   VALUE_DIR=<records dir> VALUE_OUT=<rows.json> nice -n 10 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/value-extract.eval.ts
 *
 * Env (defaults in brackets):
 *   VALUE_DIR  directory with the `games-*.jsonl.gz` records   [required]
 *   VALUE_OUT  rows JSON ({ featureNames, rows, excluded: { noWinner, finished, skipped }, games, clusters, source })   [required]
 *   LIMIT      replay only the first N games (records in file order; timing sample; `source.files` then lists the files read)
 *              [0 = all]; a non-numeric or negative value fails the run
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { it } from 'vitest';
import type { GateRecord } from './gate-extract';
import { buildValueOutput, parseLimit, readRecordsListing } from './value-extract';

const required = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
};
const DIR = required('VALUE_DIR');
const OUT = required('VALUE_OUT');
const LIMIT = parseLimit(process.env.LIMIT);

it('extracts the value rows from the recorded games', () => {
  const started = performance.now();
  const files: string[] = []; // filled as the files are reached: only those actually read when LIMIT stops early
  let read = 0;
  const all = (function* (): Generator<GateRecord> {
    for (const r of readRecordsListing(DIR, files)) {
      read++;
      yield r;
    }
  })();
  const out = buildValueOutput(all, { dir: DIR, files }, LIMIT);

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(out));
  console.table(
    Object.fromEntries(
      Object.entries(out.perScenario).map(([id, n]) => [id, { ...n, skipped: JSON.stringify(n.skipped) }]),
    ),
  );
  console.log(
    JSON.stringify(
      {
        out: OUT,
        recordsRead: read,
        gamesReplayed: out.games,
        rows: out.rows.length,
        clusters: out.clusters,
        excluded: out.excluded,
        perScenario: out.perScenario,
        wallSeconds: Number(((performance.now() - started) / 1000).toFixed(1)),
      },
      null,
      2,
    ),
  );
});
