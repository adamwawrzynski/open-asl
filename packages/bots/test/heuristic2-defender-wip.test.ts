import { describe, expect, it } from 'vitest';
import { scenarioById } from '@asl/content';
import type { SideId } from '@asl/engine';
import { BOT_CHOICES, BOTS, findBot, heuristic2Bot, heuristic2TunedWipBot, passBot } from '../src';
import type { BotRuntime } from '../src';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import { H2_DEFENDER_WIP_A_OVERRIDES, H2_DEFENDER_WIP_B_OVERRIDES, heuristic2DefenderWipABot, heuristic2DefenderWipBBot } from '../src/heuristic2';
import { attackerOf, playMatch } from './harness';

/** The three defender genes of the two best candidates of the Stage B campaign (objective 0.684375 each), copied from history.jsonl. */
const A = { pCounterattackRatio: 1.2001558579, wPreserve: 1.63640692687, pDefFireEndBelow: 0.119950956863 };
const B = { pCounterattackRatio: 1.63114852579, wPreserve: 2.23439020889, pDefFireEndBelow: 0.129873454075 };

function seat(sc: { sides: { side: SideId }[] }, side: SideId, bot: BotRuntime, opp: BotRuntime): Record<SideId, BotRuntime> {
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === side ? bot : opp;
  return bots;
}

describe('Heuristic 2.3 (defender-tuned, work in progress) A and B in the picker', () => {
  it('are registered under their own ids, names and versions, after heuristic2-t0 and before heuristic2-v20', () => {
    const ids = BOT_CHOICES.map((b) => b.id);
    expect(ids).toEqual(['random', 'pass', 'heuristic', 'heuristic2', 'heuristic2-t0', 'heuristic2-d1', 'heuristic2-d2', 'heuristic2-f1', 'mcts2', 'heuristic2-v20']);
    expect(Object.keys(BOTS)).toEqual(ids);
    expect(BOT_CHOICES.find((b) => b.id === 'heuristic2-d1')).toEqual({ id: 'heuristic2-d1', name: 'Heuristic 2.3 A (defender-tuned, work in progress)' });
    expect(BOT_CHOICES.find((b) => b.id === 'heuristic2-d2')).toEqual({ id: 'heuristic2-d2', name: 'Heuristic 2.3 B (defender-tuned, work in progress)' });
    expect(findBot('heuristic2-d1')).toBe(heuristic2DefenderWipABot);
    expect(findBot('heuristic2-d2')).toBe(heuristic2DefenderWipBBot);
    expect(heuristic2DefenderWipABot.version).toBe('2.3-wip-a');
    expect(heuristic2DefenderWipBBot.version).toBe('2.3-wip-b');
    // `heuristic2-t2` is reserved for the vector that passes the pre-registered Stage B validation.
    expect(findBot('heuristic2-t2')).toBeUndefined();
  });

  it('describe(): the defaults with exactly the three defender genes, hashes of their own', () => {
    expect(H2_DEFENDER_WIP_A_OVERRIDES).toEqual(A);
    expect(H2_DEFENDER_WIP_B_OVERRIDES).toEqual(B);
    for (const [bot, genes] of [[heuristic2DefenderWipABot, A], [heuristic2DefenderWipBBot, B]] as const) {
      const d = bot.describe();
      expect(d.params).toEqual({ ...DEFAULT_PARAMS2, ...genes });
      const moved = Object.entries(d.params).filter(([k, v]) => v !== (DEFAULT_PARAMS2 as unknown as Record<string, unknown>)[k]);
      expect(moved.map(([k]) => k).sort()).toEqual(Object.keys(genes).sort());
      expect(d.paramsHash).not.toBe(heuristic2Bot.describe().paramsHash);
      expect(d.paramsHash).not.toBe(heuristic2TunedWipBot.describe().paramsHash);
    }
    expect(heuristic2DefenderWipABot.describe().paramsHash).not.toBe(heuristic2DefenderWipBBot.describe().paramsHash);
    expect(heuristic2Bot.describe().params).toEqual(DEFAULT_PARAMS2);
  });

  it('play a legal game to the end against pass on sk-s7, on either side', async () => {
    const sc = scenarioById('sk-s7')!;
    const att = attackerOf(sc);
    const def = sc.sides.map((s) => s.side).find((s) => s !== att)!;
    for (const bot of [heuristic2DefenderWipABot, heuristic2DefenderWipBBot]) {
      for (const side of [att, def]) {
        const m = await playMatch({ scenario: sc, seed: 'd1', bots: seat(sc, side, bot, passBot), checkRedaction: true });
        expect(m.capped).toBe(false);
      }
    }
  }, 600_000);
});
