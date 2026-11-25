/**
 * [FIX-007] Golden master of Heuristic 2 at its default parameters. `heuristic2`, `heuristic2-t0` and `heuristic2-v20`
 * replay recorded games and must reproduce every action, so a gated fix (`fix*` parameters, default 0) or any other edit
 * that changes a decision of an existing bot shows up here with the index of the first diverging action.
 *
 * The fixture (test/fixtures/heuristic2-identity.json) holds, per game, a short hash of every action in play order. It was
 * recorded on the code before the `fix*` parameters existed. To re-record it (only when a decision change of an existing
 * bot is intended and accepted, never to make this test pass):
 *   UPDATE_IDENTITY=1 nice -n 10 pnpm --filter @asl/bots exec vitest run test/heuristic2-identity.test.ts
 * In that mode the games are played and recorded instead of compared (`--reporter=verbose` shows the time of each game);
 * the fixture is written only when every game was recorded (a `-t` filter or a failing game leaves it untouched).
 *
 * Games: the scenarios below (all cheap and independent of any search bot), one fixed seed. `heuristic2` plays both seats
 * (its two seats are the same game, so it is recorded once); `heuristic2-t0` and `heuristic2-v20` play the attacker and the
 * defender seat in turn against plain `heuristic2` on the other seat.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { scenarioById } from '@asl/content';
import { hashValue } from '@asl/engine';
import type { Action, SideId } from '@asl/engine';
import { findBot } from '../src';
import type { BotRuntime } from '../src';
import { attackerOf, playMatch } from './harness';

/** The scenarios of the golden master: the ones the `fix*` parameters touch (sk-s31, lma-4, sk-s33, lma-6, lma-10, ...) plus cheap others. */
const IDENTITY_SCENARIOS = ['sk-s31', 'lma-4', 'sk-s33', 'lma-6', 'sk-s17', 'sk-s7', 'lma-10', 'lma-7'] as const;
/** Bots whose play must stay bit for bit; `heuristic2` is also the opponent on the other seat. */
const IDENTITY_BOTS = ['heuristic2', 'heuristic2-t0', 'heuristic2-v20'] as const;
const SEED = 'identity0';
const FIXTURE = fileURLToPath(new URL('./fixtures/heuristic2-identity.json', import.meta.url));
const UPDATE = process.env.UPDATE_IDENTITY === '1';

type Role = 'attacker' | 'defender' | 'both';
interface Recorded {
  steps: number;
  winner: SideId | null;
  /** 8 hex characters (the head of the action's canonical hash) per action, in play order. */
  actions: string;
}
interface Fixture {
  seed: string;
  games: Record<string, Recorded>;
}

const gameKey = (scenarioId: string, botId: string, role: Role): string => `${scenarioId}|${botId}|${role}`;
const hashes = (actions: Action[]): string => actions.map((a) => hashValue(a).slice(0, 8)).join('');

function bot(id: string): BotRuntime {
  const b = findBot(id);
  if (!b) throw new Error(`unknown bot ${id}`);
  return b;
}

/** Plays one game of the golden master and returns what the fixture records. */
async function play(scenarioId: string, botId: string, role: Role): Promise<Recorded> {
  const sc = scenarioById(scenarioId)!;
  const att = attackerOf(sc);
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) {
    const underTest = role === 'both' || (role === 'attacker') === (s.side === att);
    bots[s.side] = underTest ? bot(botId) : bot('heuristic2');
  }
  const m = await playMatch({ scenario: sc, seed: SEED, bots });
  if (m.capped) throw new Error(`${scenarioId} ${botId} ${role}: hit the step cap`);
  return { steps: m.steps, winner: m.winner, actions: hashes(m.actions) };
}

/** The roles recorded per bot: plain `heuristic2` against itself once, the others on each seat. */
const rolesOf = (botId: string): Role[] => (botId === 'heuristic2' ? ['both'] : ['attacker', 'defender']);

const fixture: Fixture | null = !UPDATE && existsSync(FIXTURE) ? (JSON.parse(readFileSync(FIXTURE, 'utf8')) as Fixture) : null;

/** Every game of the golden master, in recording order. */
const GAMES = IDENTITY_SCENARIOS.flatMap((sid) => IDENTITY_BOTS.flatMap((b) => rolesOf(b).map((role) => ({ sid, b, role, key: gameKey(sid, b, role) }))));

describe('[FIX-007] heuristic2 identity golden master', () => {
  if (UPDATE) {
    const out: Fixture = { seed: SEED, games: {} };
    it.each(GAMES)('records $key (UPDATE_IDENTITY=1)', async ({ sid, b, role, key }) => {
      out.games[key] = await play(sid, b, role);
    });
    // Only a complete recording is written: a filtered run (`-t`) or a failed game must not truncate the fixture.
    afterAll(() => {
      if (GAMES.every((g) => g.key in out.games)) writeFileSync(FIXTURE, JSON.stringify(out, null, 1) + '\n');
    });
    return;
  }

  it('has a fixture that records every game of the scenario list', () => {
    expect(fixture, 'run with UPDATE_IDENTITY=1 to record test/fixtures/heuristic2-identity.json').not.toBeNull();
    expect(fixture!.seed).toBe(SEED);
    expect(Object.keys(fixture!.games).sort()).toEqual(GAMES.map((g) => g.key).sort());
  });

  it.each(GAMES)('$key replays action for action', async ({ sid, b, role, key }) => {
    const want = fixture!.games[key]!;
    const got = await play(sid, b, role);
    const n = Math.max(got.actions.length, want.actions.length) / 8;
    let first = -1;
    for (let i = 0; i < n; i++) {
      if (got.actions.slice(i * 8, i * 8 + 8) !== want.actions.slice(i * 8, i * 8 + 8)) {
        first = i;
        break;
      }
    }
    expect(first, `${key}: first diverging action index (${got.steps} actions played, ${want.steps} recorded)`).toBe(-1);
    expect({ steps: got.steps, winner: got.winner }, key).toEqual({ steps: want.steps, winner: want.winner });
  });
});
