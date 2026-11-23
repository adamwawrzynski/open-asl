import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PARAMS2,
  heuristic2Bot,
  heuristic2DefenderWipABot,
  heuristic2DefenderWipBBot,
  heuristic2LegacyBot,
  heuristic2TunedWipBot,
  makeHeuristic2Bot,
  mergeParams2,
} from '../src';
import type { Heuristic2Params } from '../src';

/** The gated behaviour fixes of `fix-heuristic2-play-defects`: 0 = the behaviour of Heuristic 2.1, 1 = the fix. */
const FIX_FLAGS = ['fixVehicleInTarget', 'fixLosFp', 'fixOwnMeleeFire', 'fixSmallArmsVsVehicles', 'fixCcAttack', 'fixClearPosture'] as const;
const EXISTING_BOTS = { heuristic2: heuristic2Bot, 'heuristic2-v20': heuristic2LegacyBot, 'heuristic2-t0': heuristic2TunedWipBot, 'heuristic2-d1': heuristic2DefenderWipABot, 'heuristic2-d2': heuristic2DefenderWipBBot };

describe('[FIX-007] the fix flags are gated parameters that default to 0', () => {
  it('lists the six flags in DEFAULT_PARAMS2 at 0', () => {
    for (const k of FIX_FLAGS) expect(DEFAULT_PARAMS2[k], k).toBe(0);
  });

  it('mergeParams2 accepts 0 and 1 for a flag and drops a boolean or NaN', () => {
    for (const k of FIX_FLAGS) {
      expect(mergeParams2({ [k]: 1 })[k], k).toBe(1);
      expect(mergeParams2({ [k]: 0 })[k], k).toBe(0);
      expect(mergeParams2({ [k]: true as unknown as number })[k], `${k} boolean`).toBe(0);
      expect(mergeParams2({ [k]: NaN })[k], `${k} NaN`).toBe(0);
    }
  });

  it('a merged parameter set has 47 fields (the 41 of Heuristic 2.1 and the six flags)', () => {
    expect(Object.keys(DEFAULT_PARAMS2)).toHaveLength(47);
    expect(Object.keys(mergeParams2({ fixCcAttack: 1 }))).toHaveLength(47);
  });

  it('describe() of every existing Heuristic 2 bot lists the flags at 0', () => {
    for (const [id, bot] of Object.entries(EXISTING_BOTS)) {
      const params = bot.describe().params as unknown as Heuristic2Params;
      for (const k of FIX_FLAGS) expect(params[k], `${id} ${k}`).toBe(0);
      expect(Object.keys(params), id).toHaveLength(47);
    }
  });

  it('a variant with one flag at 1 has a different paramsHash than the default; the default is stable', () => {
    const base = heuristic2Bot.describe().paramsHash;
    expect(makeHeuristic2Bot().describe().paramsHash).toBe(base);
    const hashes = new Set([base]);
    for (const k of FIX_FLAGS) hashes.add(makeHeuristic2Bot({ [k]: 1 }).describe().paramsHash);
    expect(hashes.size).toBe(FIX_FLAGS.length + 1);
  });
});
