/**
 * Replay extractor for the evaluation validity gate (EVL-003): replays the recorded arena games with the engine and
 * writes the rows `arena search-gate` (RL repo) consumes. Read-only on the records. One process, no workers. Run from
 * `packages/bots`, in the background:
 *   nice -n 10 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/gate-extract.eval.ts
 *
 * Env (defaults in brackets):
 *   GATE_DIR   directory with the `games-*.jsonl.gz` records   [/Users/adam.wawrzynski/Prywatne/open-asl-ai-engine/runs/leaderboard-h2-all]
 *   GATE_OUT   rows JSON ({ rows: [{ scenario, game, seed, attackerWon, turn: 2 | 4, value }], excluded: { noWinner, finished } })   [/Users/adam.wawrzynski/Prywatne/open-asl-ai-engine/runs/search-gate/rows.json]
 *   MAX_PER_SCENARIO   games kept per scenario, in `key` order; 0 = all   [60]
 *   LIMIT      replay only the first N selected games (timing sample)   [0 = all]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { it } from 'vitest';
import { excludedOf, extractRows, readRecords, selectRecords } from './gate-extract';
import type { GateRow } from './gate-extract';

const env = (name: string, def: string): string => process.env[name] || def;
const DIR = env('GATE_DIR', '/Users/adam.wawrzynski/Prywatne/open-asl-ai-engine/runs/leaderboard-h2-all');
const OUT = env('GATE_OUT', '/Users/adam.wawrzynski/Prywatne/open-asl-ai-engine/runs/search-gate/rows.json');
const MAX_PER_SCENARIO = Number(env('MAX_PER_SCENARIO', '60'));
const LIMIT = Number(env('LIMIT', '0'));

it('extracts the validity gate rows from the recorded games', () => {
  const started = performance.now();
  let read = 0;
  const all = (function* () {
    for (const r of readRecords(DIR)) {
      read++;
      yield r;
    }
  })();
  const { selected, dropped } = selectRecords(all, MAX_PER_SCENARIO);
  const todo = LIMIT > 0 ? selected.slice(0, LIMIT) : selected;

  const rows: GateRow[] = [];
  const skipped: Record<string, number> = {};
  let replayed = 0;
  let finished = 0;
  for (const rec of todo) {
    const out = extractRows(rec);
    if (out.skipped !== null) skipped[out.skipped] = (skipped[out.skipped] ?? 0) + 1;
    else replayed++;
    finished += out.finished;
    rows.push(...out.rows);
  }
  const excluded = excludedOf(dropped, finished);

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify({ rows, excluded }));
  const seedsPerScenario: Record<string, number> = {};
  for (const [scenario, seeds] of Object.entries(
    todo.reduce<Record<string, Set<string>>>((acc, r) => ((acc[r.scenarioId] ??= new Set()).add(r.seed), acc), {}),
  )) {
    seedsPerScenario[scenario] = seeds.size;
  }
  const byTurn = { 2: 0, 4: 0 };
  for (const r of rows) byTurn[r.turn]++;
  const perScenario: Record<string, number> = {};
  for (const r of todo) perScenario[r.scenarioId] = (perScenario[r.scenarioId] ?? 0) + 1;
  console.log(
    JSON.stringify(
      {
        out: OUT,
        recordsRead: read,
        dropped,
        gamesSelected: selected.length,
        gamesReplayed: replayed,
        replaySkipped: skipped,
        rows: rows.length,
        rowsByTurn: byTurn,
        gamesPerScenario: perScenario,
        seedsPerScenario,
        excluded,
        wallSeconds: Number(((performance.now() - started) / 1000).toFixed(1)),
      },
      null,
      2,
    ),
  );
});
