import { describe, expect, it } from 'vitest';
import { BOT_CHOICES, BOTS, findBot, heuristic2Bot, heuristic2DefenderWipABot, heuristic2DefenderWipBBot, heuristic2LegacyBot, heuristic2TunedWipBot } from '../src';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import { paramsHash } from '../src/util';
import { heuristic2PlayFixesBot } from '../src/heuristic2';

const FLAGS = ['fixVehicleInTarget', 'fixLosFp', 'fixOwnMeleeFire', 'fixSmallArmsVsVehicles', 'fixCcAttack', 'fixClearPosture'] as const;
const ALL_ON = Object.fromEntries(FLAGS.map((f) => [f, 1]));
/** The payload of the arena spec that FIX-008 validated: `heuristic2+<payload>`. */
const VALIDATED_PAYLOAD = 'eyJmaXhDY0F0dGFjayI6MSwiZml4Q2xlYXJQb3N0dXJlIjoxLCJmaXhMb3NGcCI6MSwiZml4T3duTWVsZWVGaXJlIjoxLCJmaXhTbWFsbEFybXNWc1ZlaGljbGVzIjoxLCJmaXhWZWhpY2xlSW5UYXJnZXQiOjF9';

/** `heuristic2` as it was at dcfe6e0, before the delivery (recorded from the running code). */
const H2_AT_DCFE6E0 = { name: 'Heuristic 2.1 (maneuver-first, defender fix)', version: '2.1', paramsHash: 'a234c8191e0707392008b8601f2d14457a695af328192427a90f5291e0ccca42' };

describe('[FIX-009] heuristic2-f1, the validated play-fix candidate, in the picker', () => {
  const f1 = heuristic2PlayFixesBot;

  it('[FIX-009] is registered under its own id, name and version', () => {
    expect(BOTS['heuristic2-f1']).toBe(heuristic2PlayFixesBot);
    expect(findBot('heuristic2-f1')).toBe(f1);
    expect(f1.id).toBe('heuristic2-f1');
    expect(f1.name).toBe('Heuristic 2.4 (play fixes)');
    expect(f1.version).toBe('2.4');
    expect(BOT_CHOICES.find((b) => b.id === 'heuristic2-f1')).toEqual({ id: 'heuristic2-f1', name: 'Heuristic 2.4 (play fixes)' });
  });

  it('[FIX-009] is listed after heuristic2-d2 and before heuristic2-v20 (mcts2 sits between f1 and v20, SEA-006)', () => {
    const order = ['random', 'pass', 'heuristic', 'heuristic2', 'heuristic2-t0', 'heuristic2-d1', 'heuristic2-d2', 'heuristic2-f1', 'mcts2', 'heuristic2-v20'];
    expect(Object.keys(BOTS)).toEqual(order);
    expect(BOT_CHOICES.map((b) => b.id)).toEqual(order);
  });

  it('[FIX-009] describe(): the defaults with exactly the six flags at 1 (47 keys), a hash of its own', () => {
    const d = f1.describe();
    expect(Object.keys(d.params)).toHaveLength(47);
    expect(d.params).toEqual({ ...DEFAULT_PARAMS2, ...ALL_ON });
    for (const f of FLAGS) expect(d.params[f]).toBe(1);
    for (const [k, v] of Object.entries(DEFAULT_PARAMS2)) if (!(FLAGS as readonly string[]).includes(k)) expect(d.params[k]).toBe(v);
    expect(d.paramsHash).toBe(paramsHash({ ...DEFAULT_PARAMS2, ...ALL_ON }));
    for (const other of [heuristic2Bot, heuristic2TunedWipBot, heuristic2DefenderWipABot, heuristic2DefenderWipBBot, heuristic2LegacyBot]) {
      expect(d.paramsHash).not.toBe(other.describe().paramsHash);
    }
  });

  it('[FIX-009] heuristic2 (the default) is unchanged: flags 0, the name, version and hash recorded at dcfe6e0', () => {
    const d = heuristic2Bot.describe();
    expect(heuristic2Bot.name).toBe(H2_AT_DCFE6E0.name);
    expect(heuristic2Bot.version).toBe(H2_AT_DCFE6E0.version);
    expect(d.paramsHash).toBe(H2_AT_DCFE6E0.paramsHash);
    expect(d.params).toEqual(DEFAULT_PARAMS2);
    for (const f of FLAGS) expect(d.params[f]).toBe(0);
  });

  it('[FIX-009] its flag set is the validated candidate spec heuristic2+<payload> (the arena hashes the same vector)', () => {
    const decoded = JSON.parse(Buffer.from(VALIDATED_PAYLOAD, 'base64url').toString('utf8'));
    expect(decoded).toEqual(ALL_ON);
    const d = f1.describe();
    const variant = { ...DEFAULT_PARAMS2, ...decoded };
    expect(d.params).toEqual(variant);
    expect(d.paramsHash).toBe(paramsHash(variant));
  });
});
