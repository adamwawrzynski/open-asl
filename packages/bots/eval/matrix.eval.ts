/**
 * Eval matrix: one bot against one opponent over scenarios x roles x seeds, one `MatchSummary` per JSONL line.
 * Run from `packages/bots`, always in the background:
 *   BOT=heuristic OPP=pass SCEN=sk-s8 ROLE=att SEEDS=2 \
 *     ../../node_modules/.bin/vitest run --config vitest.eval.config.ts eval/matrix.eval.ts
 *
 * Env (defaults in brackets):
 *   BOT        id of the bot under test (`findBot`)                                   [heuristic]
 *   BOT_PARAMS JSON of `Heuristic2Params` overrides; only for `heuristic2`, ignored when the bot has no factory yet
 *   OPP        id of the opponent                                                     [pass]
 *   SCEN       `all` (the starter-kit PLAYABLE_SCENARIOS) or a comma list of ids      [all]
 *   ROLE       `att` | `def` | `both`: the side(s) BOT plays                          [both]
 *   SEEDS      games per (scenario, side)                                             [10]
 *   SEED0      first seed index; seeds are `d<SEED0>`.. `d<SEED0+SEEDS-1>`             [0]
 *   LOS        `grid` | `pixel`                                                       [grid]
 *   SHARD      `k/n`: this process plays the games whose running index i has i % n == k [0/1]
 *   OUT        JSONL path                                                             [eval/out/matrix-<BOT>-<OPP>.jsonl]
 * A game that throws is written as `{scenarioId, side, seed, error}`. The output file is truncated at start unless
 * SHARD has n > 1 (shards append to the same file; delete it before a fresh sharded run).
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { it } from 'vitest';
import { PLAYABLE_SCENARIOS, scenarioById, scenariosOfRuleset } from '@asl/content';
import type { SideId } from '@asl/engine';
import * as bots from '../src';
import type { BotRuntime } from '../src';
import { attackerOf, playMatch } from '../test/harness';

const env = (name: string, def: string): string => process.env[name] || def;

function botById(id: string): BotRuntime {
  const b = bots.findBot(id);
  if (!b) throw new Error(`unknown bot id "${id}"`);
  return b;
}

/** The bot under test; `heuristic2` is built with BOT_PARAMS once its factory exists. */
function botUnderTest(id: string): BotRuntime {
  const params = process.env.BOT_PARAMS;
  const make = (bots as Record<string, unknown>).makeHeuristic2Bot;
  if (id === 'heuristic2' && params && typeof make === 'function') return (make as (over: unknown) => BotRuntime)(JSON.parse(params));
  return botById(id);
}

const BOT = env('BOT', 'heuristic');
const OPP = env('OPP', 'pass');
const ROLE = env('ROLE', 'both');
const SEEDS = Number(env('SEEDS', '10'));
const SEED0 = Number(env('SEED0', '0'));
const LOS = env('LOS', 'grid') as 'grid' | 'pixel';
const [SHARD_K, SHARD_N] = env('SHARD', '0/1').split('/').map(Number) as [number, number];
const OUT = env('OUT', `eval/out/matrix-${BOT}-${OPP}.jsonl`);
const SCEN = env('SCEN', 'all');

it('matrix', async () => {
  if (!['att', 'def', 'both'].includes(ROLE)) throw new Error(`ROLE must be att|def|both, got "${ROLE}"`);
  if (!Number.isInteger(SHARD_K) || !Number.isInteger(SHARD_N) || SHARD_N < 1 || SHARD_K < 0 || SHARD_K >= SHARD_N) throw new Error('SHARD must be k/n with 0 <= k < n');
  const scenarios =
    SCEN === 'all'
      ? scenariosOfRuleset('starter-kit', PLAYABLE_SCENARIOS)
      : SCEN.split(',').map((id) => {
          const sc = scenarioById(id.trim());
          if (!sc) throw new Error(`unknown scenario "${id}"`);
          return sc;
        });
  const tested = botUnderTest(BOT);
  const opponent = botById(OPP);
  mkdirSync(dirname(OUT), { recursive: true });
  if (SHARD_N === 1) writeFileSync(OUT, '');
  let index = 0;
  for (const sc of scenarios) {
    const att = attackerOf(sc);
    const def = sc.sides.map((s) => s.side).find((s) => s !== att);
    const sides: SideId[] = ROLE === 'att' ? [att] : ROLE === 'def' ? (def ? [def] : []) : def ? [att, def] : [att];
    for (const side of sides) {
      for (let i = SEED0; i < SEED0 + SEEDS; i++) {
        if (index++ % SHARD_N !== SHARD_K) continue;
        const seed = `d${i}`;
        try {
          const players: Record<SideId, BotRuntime> = {};
          for (const s of sc.sides) players[s.side] = s.side === side ? tested : opponent;
          const { actions: _actions, ...summary } = await playMatch({ scenario: sc, seed, bots: players, los: LOS });
          appendFileSync(OUT, JSON.stringify(summary) + '\n');
        } catch (e) {
          appendFileSync(OUT, JSON.stringify({ scenarioId: sc.id, side, seed, error: String((e as Error).stack ?? e).slice(0, 600) }) + '\n');
        }
      }
    }
  }
}, 86_400_000);
