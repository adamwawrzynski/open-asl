import { describe, expect, it } from 'vitest';
import { scenarioById } from '@asl/content';
import type { SideId } from '@asl/engine';
import { BOT_CHOICES, BOTS, H2_TUNED_WIP_OVERRIDES, findBot, heuristic2Bot, heuristic2LegacyBot, heuristic2TunedWipBot, passBot } from '../src';
import type { BotRuntime } from '../src';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import { attackerOf, playMatch } from './harness';

/** The 22 searched genes of the generation-5 snapshot (objective 0.6037), copied from the campaign's snapshot file. */
const SNAPSHOT = {
  wPathExposure: 0.816529503616,
  wPathCover: 0.896242218774,
  pStopThreat: 2.04652680993,
  wUrgency: 0.384046967585,
  pAllInTurns: 2.64781805355,
  pManeuverSurplus: 1.9186306929,
  pMinSupportShare: 0.329478015491,
  pBlockerRangeFactor: 1.23951661305,
  pSpareTargets: 2,
  pSwitchMargin: 0.546275939585,
  fireEndBelow: 0.0305654904006,
  wBreak: 0.71601721146,
  wPin: 0.612517311804,
  wKill: 2.30067250894,
  wBlocker: 1.67700046483,
  wHolder: 0.173196235058,
  wOtherTarget: 1.34866753269,
  pAlreadySuppressed: 0.353646534348,
  wKillVp: 0.511873668745,
  wFireOpportunity: 0.497572104835,
  wVetoRisk: 1.73881044481,
  wLossRatio: 1.07673773683,
};

/** `bot` on `side`, `opp` on every other side. */
function seat(sc: { sides: { side: SideId }[] }, side: SideId, bot: BotRuntime, opp: BotRuntime): Record<SideId, BotRuntime> {
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === side ? bot : opp;
  return bots;
}

describe('Heuristic 2.2 (tuned, work in progress) in the picker', () => {
  it('is registered under its own id, name and version, between heuristic2 and heuristic2-v20', () => {
    const ids = BOT_CHOICES.map((b) => b.id);
    expect(ids).toEqual(['random', 'pass', 'heuristic', 'heuristic2', 'heuristic2-t0', 'heuristic2-d1', 'heuristic2-d2', 'heuristic2-f1', 'mcts2', 'heuristic2-v20']);
    expect(Object.keys(BOTS)).toEqual(ids);
    expect(BOT_CHOICES.find((b) => b.id === 'heuristic2-t0')).toEqual({ id: 'heuristic2-t0', name: 'Heuristic 2.2 (tuned, work in progress)' });
    expect(findBot('heuristic2-t0')).toBe(heuristic2TunedWipBot);
    expect(heuristic2TunedWipBot.id).toBe('heuristic2-t0');
    expect(heuristic2TunedWipBot.version).toBe('2.2-wip');
    // `heuristic2-t1` is reserved for the vector that passes the pre-registered validation.
    expect(findBot('heuristic2-t1')).toBeUndefined();
  });

  it('describe(): the defaults with exactly the 22 searched genes of the snapshot, a hash of its own', () => {
    expect(H2_TUNED_WIP_OVERRIDES).toEqual(SNAPSHOT);
    expect(Object.keys(H2_TUNED_WIP_OVERRIDES)).toHaveLength(22);
    const d = heuristic2TunedWipBot.describe();
    expect(d.params).toEqual({ ...DEFAULT_PARAMS2, ...SNAPSHOT });
    expect(d.params['pSpareTargets']).toBe(2);
    expect(d.paramsHash).not.toBe(heuristic2Bot.describe().paramsHash);
    expect(d.paramsHash).not.toBe(heuristic2LegacyBot.describe().paramsHash);
    // No field outside the 22 genes moves, and the defaults themselves are untouched.
    const moved = Object.entries(d.params).filter(([k, v]) => v !== (DEFAULT_PARAMS2 as unknown as Record<string, unknown>)[k]);
    expect(moved.length).toBeLessThanOrEqual(22);
    expect(moved.map(([k]) => k).sort()).toEqual(Object.keys(SNAPSHOT).sort());
    expect(heuristic2Bot.describe().params).toEqual(DEFAULT_PARAMS2);
  });

  it('plays a legal game to the end against pass on sk-s7, on either side', async () => {
    const sc = scenarioById('sk-s7')!;
    const att = attackerOf(sc);
    const def = sc.sides.map((s) => s.side).find((s) => s !== att)!;
    for (const side of [att, def]) {
      const m = await playMatch({ scenario: sc, seed: 'd0', bots: seat(sc, side, heuristic2TunedWipBot, passBot), checkRedaction: true });
      expect(m.capped).toBe(false);
    }
  }, 600_000);
});
