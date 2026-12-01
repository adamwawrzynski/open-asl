/**
 * Acceptance matrix of Heuristic 2: the starter-kit scenarios x seeds `d0..d<SEEDS-1>` x seven matchups, one
 * `MatchSummary` per JSONL line; then a `REPORT=1` run turns the JSONL into the markdown report (`eval/report.ts`).
 * Run from `packages/bots`, always in the background:
 *   rm -f eval/out/acceptance.jsonl
 *   SHARD=0/2 ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/acceptance.eval.ts   # and SHARD=1/2
 *   REPORT=1  ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/acceptance.eval.ts
 *
 * Matchups per (scenario, seed): H2 as attacker and as defender vs `pass`, vs `random`, vs R1 (`heuristic`), and R1 vs R1
 * (the baseline of C4b). The attacker is `attackerOf(scenario)`.
 *
 * Env (defaults in brackets):
 *   SCEN        `all` (the starter-kit PLAYABLE_SCENARIOS) or a comma list of ids                    [all]
 *   SEEDS       games per (scenario, matchup)                                                       [10]
 *   LOS         `grid` | `pixel`                                                                      [grid]
 *   SHARD       `k/n`: this process plays the games whose running index i has i % n == k             [0/1]
 *   OUT         JSONL path (truncated at start unless SHARD has n > 1: delete it before a sharded run) [eval/out/acceptance.jsonl]
 *   REPORT      `1`: no games are played; reads OUT (and PIXEL_OUT when the file exists) and writes the report
 *   REPORT_OUT  markdown path of the report  [../../experiments/M1-heuristic2-acceptance.md]
 *   PIXEL_OUT   JSONL of the optional pixel-LOS sample, reported as a separate table  [eval/out/acceptance-pixel.jsonl]
 * A game that throws is written as `{scenarioId, matchup, seed, error}` and reported (it is not counted as a loss).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { it } from 'vitest';
import { PLAYABLE_SCENARIOS, scenarioById, scenariosOfRuleset } from '@asl/content';
import type { SideId } from '@asl/engine';
import { H2_EXCLUDED, heuristic2Bot, heuristicBot, passBot, randomBot } from '../src';
import type { BotRuntime } from '../src';
import { attackerOf, playMatch } from '../test/harness';
import type { MatchSummary } from '../test/harness';
import { renderReport, renderScenarioTable, summarise } from './report';

const env = (name: string, def: string): string => process.env[name] || def;
const SCEN = env('SCEN', 'all');
const SEEDS = Number(env('SEEDS', '10'));
const LOS = env('LOS', 'grid') as 'grid' | 'pixel';
const [SHARD_K, SHARD_N] = env('SHARD', '0/1').split('/').map(Number) as [number, number];
const OUT = env('OUT', 'eval/out/acceptance.jsonl');
const REPORT = !!process.env.REPORT;
const REPORT_OUT = env('REPORT_OUT', '../../experiments/M1-heuristic2-acceptance.md');
const PIXEL_OUT = env('PIXEL_OUT', 'eval/out/acceptance-pixel.jsonl');

/** [matchup name, bot of the attacker, bot of the defender]. */
const MATCHUPS: readonly [string, BotRuntime, BotRuntime][] = [
  ['h2att-pass', heuristic2Bot, passBot],
  ['h2def-pass', passBot, heuristic2Bot],
  ['h2att-random', heuristic2Bot, randomBot],
  ['h2def-random', randomBot, heuristic2Bot],
  ['h2att-r1', heuristic2Bot, heuristicBot],
  ['h2def-r1', heuristicBot, heuristic2Bot],
  ['r1att-r1', heuristicBot, heuristicBot],
];

interface ErrorLine {
  scenarioId: string;
  matchup: string;
  seed: string;
  error: string;
}

const readJsonl = (path: string): (MatchSummary | ErrorLine)[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as MatchSummary | ErrorLine);

const isError = (x: MatchSummary | ErrorLine): x is ErrorLine => 'error' in x;

it.skipIf(REPORT)('acceptance matrix', async () => {
  if (!Number.isInteger(SHARD_K) || !Number.isInteger(SHARD_N) || SHARD_N < 1 || SHARD_K < 0 || SHARD_K >= SHARD_N) throw new Error('SHARD must be k/n with 0 <= k < n');
  const scenarios =
    SCEN === 'all'
      ? scenariosOfRuleset('starter-kit', PLAYABLE_SCENARIOS)
      : SCEN.split(',').map((id) => {
          const sc = scenarioById(id.trim());
          if (!sc) throw new Error(`unknown scenario "${id}"`);
          return sc;
        });
  mkdirSync(dirname(OUT), { recursive: true });
  if (SHARD_N === 1) writeFileSync(OUT, '');
  let index = 0;
  for (const sc of scenarios) {
    const att = attackerOf(sc);
    const def = sc.sides.map((s) => s.side).find((s) => s !== att);
    if (!def) continue;
    for (const [name, attBot, defBot] of MATCHUPS) {
      for (let i = 0; i < SEEDS; i++) {
        if (index++ % SHARD_N !== SHARD_K) continue;
        const seed = `d${i}`;
        const bots: Record<SideId, BotRuntime> = { [att]: attBot, [def]: defBot };
        try {
          const { actions: _actions, ...summary } = await playMatch({ scenario: sc, seed, bots, los: LOS });
          appendFileSync(OUT, JSON.stringify(summary) + '\n');
        } catch (e) {
          const line: ErrorLine = { scenarioId: sc.id, matchup: name, seed, error: String((e as Error).stack ?? e).slice(0, 600) };
          appendFileSync(OUT, JSON.stringify(line) + '\n');
        }
      }
    }
  }
}, 86_400_000);

it.skipIf(!REPORT)('acceptance report', () => {
  const lines = readJsonl(OUT);
  const records = lines.filter((x): x is MatchSummary => !isError(x));
  const errors = lines.filter(isError);
  const report = summarise(records, H2_EXCLUDED, errors.length);
  const parts = [
    '# Heuristic 2 acceptance matrix',
    '',
    `Games: ${records.length} (grid LOS), errors: ${errors.length}. Win rates are Heuristic 2's (R1's in the last column).`,
    '',
    renderReport(report),
  ];
  if (errors.length > 0) {
    parts.push('', '## Games that threw', '', ...errors.map((e) => `- ${e.scenarioId} ${e.matchup} ${e.seed}: ${e.error.split('\n')[0]}`));
  }
  if (existsSync(PIXEL_OUT)) {
    const px = readJsonl(PIXEL_OUT);
    const pxRecords = px.filter((x): x is MatchSummary => !isError(x));
    parts.push('', '## Pixel-LOS sample (informational)', '', `Games: ${pxRecords.length}, errors: ${px.filter(isError).length}.`, '', renderScenarioTable(summarise(pxRecords, H2_EXCLUDED).perScenario));
  }
  mkdirSync(dirname(REPORT_OUT), { recursive: true });
  writeFileSync(REPORT_OUT, parts.join('\n') + '\n');
  console.log(parts.join('\n'));
});
