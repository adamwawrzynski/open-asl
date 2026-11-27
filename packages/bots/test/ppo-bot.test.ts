/**
 * The delivery path of a PPO bot (R6, PPO-008): `makePpoBot` binds a policy-value model to the cell (scenario, side) it was trained for, and the registry
 * takes it through `registerBot`. This unit registers NO model: the identity test pins the built-in registry to the literals recorded from the code before
 * the unit, so any entry added here (or any change of an existing bot) fails it.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scenarioById } from '@asl/content';
import type { SideId } from '@asl/engine';
import { BOT_CHOICES, BOTS, findBot, registerBot, resolveBot, unregisterBot, rngFor } from '../src';
import type { BotChoose } from '../src';
import { loadImitationModel, makeImitationBot, makePpoBot, ppoModelFromJson } from '../src/imitation';
import { imitationModelJson } from './imitationModelFixture';
import { positions } from './imitationPositions';

const FIXTURE = fileURLToPath(new URL('./fixtures/imitation-parity-value/model.json', import.meta.url));
const text = readFileSync(FIXTURE, 'utf8');
const model = ppoModelFromJson(text);

const sc = scenarioById('sk-s7')!;
const [sideA, sideB] = sc.sides.map((s) => s.side) as [SideId, SideId];
const bot = () => makePpoBot({ id: 'ppo-sk-s7-a', name: 'PPO (sk-s7, A)', model, scenarioId: 'sk-s7', side: sideA });

// Recorded from the registry before this unit changed anything (see the report of U9: a throwaway test dumped Object.keys(BOTS) and each describe().paramsHash).
const BUILT_IN_IDS = ['random', 'pass', 'heuristic', 'heuristic2', 'heuristic2-t0', 'heuristic2-d1', 'heuristic2-d2', 'heuristic2-f1', 'mcts2', 'heuristic2-v20'];
const BUILT_IN_HASHES: Record<string, string> = {
  random: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
  pass: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
  heuristic: '943318612ce115b24db75e119aebfc641198dbda0ba58ecf0624eab5079b1416',
  heuristic2: 'a234c8191e0707392008b8601f2d14457a695af328192427a90f5291e0ccca42',
  'heuristic2-t0': '4d0dae139fe05313bb3231640ebda524f94f7880aeec7fa2ebb91aec673d5be3',
  'heuristic2-d1': 'f04e82a3c0f3bdd4c43ad4368d96d6e13622a242c86a80e4b96b307dee3852c1',
  'heuristic2-d2': '90970b300ae7268b4acf566077b20ea8e07d03256a9fa63308af22560fce6242',
  'heuristic2-f1': '5b603e40806776525ff2a799507c31b209d807f3cd89ac25ab2cecf3748cf1d6',
  mcts2: 'ddbffe80797bb7831780c906b99a7b9c8a7d06167e1c247ce11d5604da260d89',
  'heuristic2-v20': '23a8d547bced31ceab47d2b86f280451ff272a550fc0e641065acbdc0622a00b',
};
const BUILT_IN_CHOICES = [
  { id: 'random', name: 'Random legal moves' },
  { id: 'pass', name: 'Passive (ends every phase)' },
  { id: 'heuristic', name: 'Heuristic R1' },
  { id: 'heuristic2', name: 'Heuristic 2.1 (maneuver-first, defender fix)' },
  { id: 'heuristic2-t0', name: 'Heuristic 2.2 (tuned, work in progress)' },
  { id: 'heuristic2-d1', name: 'Heuristic 2.3 A (defender-tuned, work in progress)' },
  { id: 'heuristic2-d2', name: 'Heuristic 2.3 B (defender-tuned, work in progress)' },
  { id: 'heuristic2-f1', name: 'Heuristic 2.4 (play fixes)' },
  { id: 'mcts2', name: 'Search (mcts2)' },
  { id: 'heuristic2-v20', name: 'Heuristic 2.0 (before the defender fix)' },
];

describe('[PPO-008] the registry identity: this unit registers no model', () => {
  it('[PPO-008] the built-in ids, their parameter hashes and the picker choices are those recorded before the unit', () => {
    expect(Object.keys(BOTS)).toEqual(BUILT_IN_IDS);
    expect(Object.fromEntries(Object.entries(BOTS).map(([k, b]) => [k, b.describe().paramsHash]))).toEqual(BUILT_IN_HASHES);
    expect(BOT_CHOICES).toEqual(BUILT_IN_CHOICES);
  });
});

describe('[PPO-008] makePpoBot: identity and cell binding', () => {
  it('[PPO-008] carries the id and the name given', () => {
    const b = bot();
    expect(b.id).toBe('ppo-sk-s7-a');
    expect(b.name).toBe('PPO (sk-s7, A)');
  });

  it('[PPO-008] refuses an id outside the bot id pattern', () => {
    for (const id of ['', 'Has Caps', 'ppo/x', 'a'.repeat(41), 'ünï']) {
      expect(() => makePpoBot({ id, name: 'x', model, scenarioId: 'sk-s7', side: sideA }), id).toThrow(/id/);
    }
    expect(() => makePpoBot({ id: 'a'.repeat(40), name: 'x', model, scenarioId: 'sk-s7', side: sideA })).not.toThrow();
  });

  it('[PPO-008] supports exactly the cell it was trained for: the cell, the other side of its scenario, another scenario', () => {
    const b = bot();
    const other = scenarioById('sk-s28')!;
    expect(b.supports(sc, sideA)).toBe(true);
    expect(b.supports(sc, sideB)).toBe(false);
    expect(b.supports(other, sideA)).toBe(false);
    expect(other.sides.every((s) => !b.supports(other, s.side))).toBe(true);
  });
});

describe('[PPO-008] makePpoBot: play and description', () => {
  it('[PPO-008] plays the greedy imit play of the model on recorded decisions; the value head is ignored', async () => {
    expect(model.value).toBeDefined();
    const ppo = bot();
    const imit = makeImitationBot({ model });
    const ps = (await positions('sk-s7', 12)).filter((p) => p.side === sideA);
    expect(ps.length).toBeGreaterThan(2);
    const ctrl = new AbortController();
    for (const p of ps) {
      const init = { scenario: sc, side: p.side, engine: p.engine, seed: 'ppo-008' };
      const s1 = await ppo.start(init);
      const s2 = await imit.start(init);
      const req = (): BotChoose => ({ view: p.view, legal: p.legal, rand: rngFor('ppo-008', p.side, 'ppo-test'), signal: ctrl.signal });
      expect(await s1.choose(req())).toEqual(await s2.choose(req()));
    }
  });

  it('[PPO-008] describe() carries the cell, the feature schema and the model hash; weights and cell change the parameter hash, nothing else does', () => {
    const d = bot().describe();
    expect(d.params).toMatchObject({ scenarioId: 'sk-s7', side: sideA, featureSchema: 2, model: { hash: model.hash, featureSchema: 2 } });
    expect(d.paramsHash).toMatch(/^[0-9a-f]{64}$/);
    expect(bot().describe()).toEqual(d);
    const doc = JSON.parse(text) as { weights: Record<string, { data: number[] }> };
    const first = Object.values(doc.weights)[0]!;
    first.data[0] = Math.fround(first.data[0]! + 0.25);
    const changed = ppoModelFromJson(JSON.stringify(doc));
    expect(changed.hash).not.toBe(model.hash);
    expect(makePpoBot({ id: 'x', name: 'x', model: changed, scenarioId: 'sk-s7', side: sideA }).describe().paramsHash).not.toBe(d.paramsHash);
    expect(makePpoBot({ id: 'x', name: 'x', model, scenarioId: 'sk-s7', side: sideB }).describe().paramsHash).not.toBe(d.paramsHash);
    expect(makePpoBot({ id: 'x', name: 'x', model, scenarioId: 'sk-s28', side: sideA }).describe().paramsHash).not.toBe(d.paramsHash);
  });

  it('[PPO-008] a description does not alias the bot: mutating it changes nothing', () => {
    const b = bot();
    const d = b.describe();
    (d.params as { scenarioId: string }).scenarioId = 'changed';
    expect(b.describe().params).toMatchObject({ scenarioId: 'sk-s7' });
  });
});

describe('[PPO-008] the registration path', () => {
  it('[PPO-008] registerBot makes the bot findable and resolvable, unregisterBot removes it, the built-in registry is intact', () => {
    const b = bot();
    try {
      registerBot(b);
      expect(findBot(b.id)).toBe(b);
      expect(resolveBot(b.id)).toBe(b);
      expect(Object.keys(BOTS)).toEqual([...BUILT_IN_IDS, b.id]);
    } finally {
      unregisterBot(b.id);
    }
    expect(findBot(b.id)).toBeUndefined();
    expect(resolveBot(b.id)).not.toBe(b);
    expect(Object.keys(BOTS)).toEqual(BUILT_IN_IDS);
  });
});

describe('[PPO-008] the model a PPO bot accepts', () => {
  it('[PPO-008] ppoModelFromJson accepts the JSON of a trained policy-value model (schema 2, with a value head)', () => {
    expect(model.featureSchema).toBe(2);
    expect(model.value).toBeDefined();
    expect(model.hash).toBe(loadImitationModel(JSON.parse(text)).hash);
  });

  it('[PPO-008] a model of feature schema 1 is refused, naming the schema', () => {
    const v1 = loadImitationModel(imitationModelJson({ featureSchema: 1 }));
    expect(() => makePpoBot({ id: 'x', name: 'x', model: v1, scenarioId: 'sk-s7', side: sideA })).toThrow(/feature schema 1/);
  });

  it('[PPO-008] a model whose name lists do not match its schema is refused, naming the schema', () => {
    const doc = JSON.parse(text) as { featureSchema: number };
    doc.featureSchema = 1;
    expect(() => ppoModelFromJson(JSON.stringify(doc))).toThrow(/feature schema/);
    expect(() => ppoModelFromJson('not json')).toThrow();
  });

  it('[PPO-008] a model that did not come from the loader is refused', () => {
    expect(() => makePpoBot({ id: 'x', name: 'x', model: JSON.parse(text), scenarioId: 'sk-s7', side: sideA })).toThrow();
  });
});

