import { describe, expect, it, vi } from 'vitest';
import { scenarioById } from '@asl/content';
import { redactState } from '@asl/rules';
import type { Action, Engine, GameState, SideId } from '@asl/engine';
import { heuristic2Bot, loadValueModel, evaluateLearned, makeHeuristic2Bot, rngFor } from '../src';
import type { BotChoose, BotInit, BotRuntime } from '../src';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import { evaluate } from '../src/search/eval';
import { DEFAULT_MCTS2_CONFIG, makeMcts2Bot } from '../src/search/mcts';
import type { Mcts2Config, Mcts2Runtime } from '../src/search/mcts';
import { simEngineFor, simulateRollout } from '../src/search/sim';
import type { RolloutSpec } from '../src/search/sim';
import type { SearchSession } from '../src/search/stats';
import { advanceUntil, playMatch } from './harness';
import type { MatchRecord } from './harness';
import { modelJson } from './valueModelFixture';

const sk7 = scenarioById('sk-s7')!;
const sides = sk7.sides.map((s) => s.side);
const attacker = sk7.firstSide;
const defender = sides.find((s) => s !== attacker)!;

interface Position {
  init: BotInit;
  view: GameState;
  legal: Action[];
}

/** The first decision of an own Player Turn of `seat` from Player Turn `turn` on, in sk-s7, as the seat's view. */
async function position(seat: SideId, turn: number): Promise<Position> {
  const seed = 'mv-pos';
  const { engine, state } = await advanceUntil({
    scenario: sk7,
    seed,
    bots: { [attacker]: heuristic2Bot, [defender]: heuristic2Bot },
    until: (s) => s.attacker === seat && s.turn >= turn,
  });
  expect(engine.currentDecision(state)!.owner).toBe(seat);
  return { init: { scenario: sk7, side: seat, engine, seed }, view: redactState(engine, state, seat), legal: engine.legalActions(state, seat) };
}

const rolloutSpec = (p: Position, over: Partial<RolloutSpec> = {}): RolloutSpec => ({
  init: p.init,
  view: p.view,
  base: {},
  preset: {},
  opponentTurns: 1,
  searchIndex: 0,
  rolloutIndex: 0,
  ...over,
});

/** A loaded model whose bias makes the attacker's probability different from 0.5 (so its value is not 0). */
const biased = loadValueModel(modelJson({ bias: 1.5 }));

describe('rollout valuation function (VAL-006)', () => {
  it('[VAL-006] a rollout with a valueFn values its final position with it, for the seat', async () => {
    const p = await position(attacker, 2);
    const seen: { view: GameState; side: SideId }[] = [];
    const valueFn = vi.fn((view: GameState, side: SideId, _engine: Engine) => {
      seen.push({ view, side });
      return 0.37;
    });
    const r = await simulateRollout(rolloutSpec(p, { valueFn }), { sliceMs: 0 });
    expect(r.value).toBe(0.37);
    expect(valueFn).toHaveBeenCalledTimes(1);
    expect(seen[0]!.view).toBe(r.final);
    expect(seen[0]!.side).toBe(attacker);
    expect(valueFn.mock.calls[0]![2]).toBe(simEngineFor(p.init.engine));
  }, 60_000);

  it('[VAL-006] a valueFn of evaluateLearned gives the learned value of the final position, not evaluate', async () => {
    const p = await position(attacker, 2);
    const valueFn = (view: GameState, side: SideId, engine: Engine): number => evaluateLearned(view, side, engine, biased);
    const learned = await simulateRollout(rolloutSpec(p, { valueFn }), { sliceMs: 0 });
    const plain = await simulateRollout(rolloutSpec(p), { sliceMs: 0 });
    const engine = simEngineFor(p.init.engine);
    expect(learned.value).toBe(evaluateLearned(learned.final, attacker, engine, biased));
    expect(learned.value).not.toBe(0);
    expect(plain.value).toBe(evaluate(plain.final, attacker, engine));
    expect(learned.value).not.toBe(plain.value);
    // The play is the same: the valuation is the only difference.
    expect(learned.final).toEqual(plain.final);
  }, 60_000);

  it('[VAL-006] without a valueFn the rollout values with evaluate, as in R3', async () => {
    const p = await position(defender, 2);
    const r = await simulateRollout(rolloutSpec(p), { sliceMs: 0 });
    expect(r.value).toBe(evaluate(r.final, defender, simEngineFor(p.init.engine)));
  }, 60_000);
});

type Rollout = NonNullable<Mcts2Runtime['rollout']>;

const sameRand = (seed: string, side: SideId): (() => number) => rngFor(seed, side, 'mcts-value-test');

/** `bot` on `seat` against plain H2 in sk-s7, up to `stepCap` decisions. */
async function play(bot: BotRuntime, seat: SideId, seed: string, stepCap?: number): Promise<MatchRecord> {
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sk7.sides) bots[s.side] = s.side === seat ? bot : heuristic2Bot;
  return playMatch({ scenario: sk7, seed, bots, rngFactory: sameRand, stepCap });
}

/** A mcts2 bot that keeps the sessions it starts, so a test can read their statistics. */
function recording(bot: ReturnType<typeof makeMcts2Bot>): { bot: BotRuntime; sessions: SearchSession[] } {
  const sessions: SearchSession[] = [];
  const wrapped: BotRuntime = {
    ...bot,
    start: async (init) => {
      const s = await bot.start(init);
      sessions.push(s);
      return s;
    },
  };
  return { bot: wrapped, sessions };
}

function req(p: Position): BotChoose {
  return { view: p.view, legal: p.legal, rand: rngFor(p.init.seed, p.init.side, 'mcts-value-test'), signal: new AbortController().signal };
}

/** A different loaded model: the same weights, another bias. */
const other = loadValueModel(modelJson({ bias: -1.5 }));

/** Decisions of a short game: enough for a few own Player Turns with searches of 2 rollouts each. */
const SHORT = 400;

describe('mcts2 without value is R3 (VAL-006, VAL-007)', () => {
  it('[VAL-006] a configuration with value undefined plays the same actions and statistics as the default one, both seats', async () => {
    for (const seat of [attacker, defender]) {
      const plain = recording(makeMcts2Bot({ sims: 2 }));
      const explicit = recording(makeMcts2Bot({ sims: 2, value: undefined }));
      const a = await play(plain.bot, seat, 'mv-id', SHORT);
      const b = await play(explicit.bot, seat, 'mv-id', SHORT);
      expect(a.actions.length).toBeGreaterThan(60);
      expect(b.actions).toEqual(a.actions);
      const sa = plain.sessions[0]!.stats();
      expect(sa.searches).toBeGreaterThanOrEqual(1);
      expect({ ...explicit.sessions[0]!.stats(), wallMs: 0 }).toEqual({ ...sa, wallMs: 0 });
    }
  }, 180_000);

  it('[VAL-006] without value the rollout spec carries no valueFn at all', async () => {
    const specs: RolloutSpec[] = [];
    const spy: Rollout = async (spec) => {
      specs.push(spec);
      return 0;
    };
    const p = await position(attacker, 2);
    for (const config of [{ sims: 2 }, { sims: 2, value: undefined }]) {
      specs.length = 0;
      await (await makeMcts2Bot(config, { rollout: spy }).start(p.init)).choose(req(p));
      expect(specs).toHaveLength(2);
      for (const spec of specs) expect(Object.keys(spec)).not.toContain('valueFn');
    }
  });
});

describe('mcts2 with value (VAL-006)', () => {
  it('[VAL-006] with sims 0 every decision equals plain H2 and the value is never called', async () => {
    for (const seat of [attacker, defender]) {
      const rolloutCalls = vi.fn<Rollout>(async () => 0);
      const { bot, sessions } = recording(makeMcts2Bot({ sims: 0, value: biased }, { rollout: rolloutCalls }));
      const search = await play(bot, seat, 'mv-sims0');
      const plain = await play(makeHeuristic2Bot(), seat, 'mv-sims0');
      expect(search.actions.length).toBeGreaterThan(50);
      expect(search.actions).toEqual(plain.actions);
      expect(rolloutCalls).not.toHaveBeenCalled();
      expect(sessions[0]!.stats()).toMatchObject({ searches: 0, rollouts: 0 });
    }
  }, 120_000);

  it('[VAL-006] with a single preset (no search) every decision equals H2 with that preset and the value is never called', async () => {
    const rolloutCalls = vi.fn<Rollout>(async () => 0);
    const search = await play(makeMcts2Bot({ sims: 4, presets: ['default'], value: biased }, { rollout: rolloutCalls }), attacker, 'mv-single');
    const plain = await play(makeHeuristic2Bot(), attacker, 'mv-single');
    expect(search.actions).toEqual(plain.actions);
    expect(rolloutCalls).not.toHaveBeenCalled();
  }, 60_000);

  it('[VAL-006] every rollout of a search gets a valuation function that is evaluateLearned of the model, and only the valuation differs', async () => {
    const p = await position(defender, 2);
    const specs: RolloutSpec[] = [];
    const spy: Rollout = async (spec) => {
      specs.push(spec);
      return 0;
    };
    const base = { wFire: 1.25 };
    await (await makeMcts2Bot({ sims: 2, base, opponentTurns: 2, value: biased }, { rollout: spy }).start(p.init)).choose(req(p));
    const without: RolloutSpec[] = [];
    await (
      await makeMcts2Bot(
        { sims: 2, base, opponentTurns: 2 },
        {
          rollout: async (spec) => {
            without.push(spec);
            return 0;
          },
        },
      ).start(p.init)
    ).choose(req(p));
    expect(specs).toHaveLength(2);
    const engine = simEngineFor(p.init.engine);
    for (const [i, spec] of specs.entries()) {
      expect(typeof spec.valueFn).toBe('function');
      expect(spec.valueFn!(p.view, defender, engine)).toBe(evaluateLearned(p.view, defender, engine, biased));
      expect(spec.valueFn!(p.view, defender, engine)).not.toBe(evaluate(p.view, defender, engine));
      const { valueFn: _v, ...rest } = spec;
      expect(rest).toEqual(without[i]);
    }
  });

  it('[VAL-006] a real search with value runs sims rollouts, values them learned, and plays a legal action', async () => {
    const p = await position(attacker, 2);
    const s = await makeMcts2Bot({ sims: 2, value: biased }).start(p.init);
    const a = await s.choose(req(p));
    expect(p.legal).toContain(a);
    expect((s as SearchSession).stats()).toMatchObject({ searches: 1, rollouts: 2, swallowedErrors: 0 });
  }, 120_000);

  it('[VAL-006] the same game twice with value gives the same actions (determinism), with 1 and with 0 opponent turns', async () => {
    for (const opponentTurns of [1, 0]) {
      const config: Partial<Mcts2Config> = { sims: 2, opponentTurns, value: biased };
      const a = await play(makeMcts2Bot(config), attacker, 'mv-det', SHORT);
      const b = await play(makeMcts2Bot(config), attacker, 'mv-det', SHORT);
      expect(a.actions.length).toBeGreaterThan(60);
      expect(b.actions).toEqual(a.actions);
    }
  }, 240_000);
});

describe('mcts2 value configuration (VAL-006, VAL-007)', () => {
  it('[VAL-006] opponentTurns 0 is accepted with value and plays: its rollouts end at the end of the own segment', async () => {
    expect(() => makeMcts2Bot({ opponentTurns: 0, value: biased })).not.toThrow();
    const p = await position(attacker, 2);
    const specs: RolloutSpec[] = [];
    const s = await makeMcts2Bot(
      { sims: 2, opponentTurns: 0, value: biased },
      {
        rollout: async (spec, run) => {
          specs.push(spec);
          return (await simulateRollout(spec, run)).value;
        },
      },
    ).start(p.init);
    const a = await s.choose(req(p));
    expect(p.legal).toContain(a);
    expect(specs.map((x) => x.opponentTurns)).toEqual([0, 0]);
    expect((s as SearchSession).stats()).toMatchObject({ searches: 1, rollouts: 2, swallowedErrors: 0 });
  }, 120_000);

  it('[VAL-006] opponentTurns 0 without value is rejected with the message of R3; other bad values are still rejected with value', () => {
    expect(() => makeMcts2Bot({ opponentTurns: 0 })).toThrow('mcts2: opponentTurns must be a whole number >= 1, got 0');
    expect(() => makeMcts2Bot({ opponentTurns: 0, value: undefined })).toThrow('mcts2: opponentTurns must be a whole number >= 1, got 0');
    expect(() => makeMcts2Bot({ opponentTurns: -1, value: biased })).toThrow(/opponentTurns/);
    expect(() => makeMcts2Bot({ opponentTurns: 0.5, value: biased })).toThrow(/opponentTurns/);
    expect(() => makeMcts2Bot({ opponentTurns: '0' as unknown as number, value: biased })).toThrow(/opponentTurns/);
  });

  it('[VAL-006] opponentTurns 0 with a second own segment (depthTurns 2) is rejected at construction, not in the middle of a search', () => {
    expect(() => makeMcts2Bot({ sims: 4, depthTurns: 2, opponentTurns: 0, value: biased })).toThrow(/opponentTurns.*depthTurns|depthTurns.*opponentTurns/);
    expect(() => makeMcts2Bot({ sims: 4, depthTurns: 2, opponentTurns: 1, value: biased })).not.toThrow();
  });

  it.each([
    ['an empty object', {}],
    ['null', null],
    ['a string', 'abc123'],
    ['a model hash', biased.hash],
    ['a model document that was not loaded', modelJson()],
    ['an unfrozen copy of a loaded model', { ...biased }],
    ['a frozen object with only a hash', Object.freeze({ hash: 'abc' })],
    ['a frozen loaded-looking model with a short weights array', Object.freeze({ ...biased, weights: Object.freeze([0]) })],
  ])('[VAL-006] a value that is %s is a construction error naming value (no fallback to evaluate)', (_name, value) => {
    expect(() => makeMcts2Bot({ sims: 2, value: value as never })).toThrow(/mcts2: value/);
    expect(() => makeMcts2Bot({ sims: 0, value: value as never })).toThrow(/mcts2: value/);
  });

  it('[VAL-006] a loaded model is accepted, with any sims', () => {
    expect(() => makeMcts2Bot({ value: biased })).not.toThrow();
    expect(() => makeMcts2Bot({ sims: 0, value: biased })).not.toThrow();
    expect(() => makeMcts2Bot({ sims: 4, depthTurns: 2, value: loadValueModel(modelJson()) })).not.toThrow();
  });

  it('[VAL-007] value is a known key; any other unknown key is still rejected naming it', () => {
    expect(() => makeMcts2Bot({ value: biased, simz: 8 } as never)).toThrow(/simz/);
    expect(() => makeMcts2Bot({ valu: biased } as never)).toThrow(/valu/);
  });

  it('[VAL-006] the default configuration has no value', () => {
    expect(Object.keys(DEFAULT_MCTS2_CONFIG)).toEqual(['sims', 'presets', 'depthTurns', 'opponentTurns', 'exploration', 'base']);
    expect(DEFAULT_MCTS2_CONFIG.value).toBeUndefined();
  });
});

describe('mcts2 description with value (VAL-007)', () => {
  /** The description and parameter hash of R3's mcts2 at these configurations, pinned before this change. */
  const R3_DEFAULT_HASH = 'eff0b5e56ef0291f47b8bcb8abff4a4b773420e4506c1d883c3e74bdbaf4a4d2';
  const R3_CUSTOM_HASH = '23a92e7c70d54b1484b34e5f127fb87523b010765e6fdb89f0d827cfab619622';

  it('[VAL-007] without value the description and the parameter hash are exactly R3\'s', () => {
    // R3's default configuration had 32 simulations; the delivery of mcts2 (SEA-006) made 16 the default of `makeMcts2Bot({})`, so R3's configuration is named explicitly here (its hash is unchanged).
    const d = makeMcts2Bot({ sims: 32 }).describe();
    expect(d.params).toEqual({
      sims: 32,
      presets: [
        { name: 'default', overrides: {} },
        { name: 'allin', overrides: { wPathExposure: 0, pStopThreat: 1e9, pAllInTurns: 99, pManeuverSurplus: 99, wVetoRisk: 0, wLossRatio: 0 } },
      ],
      depthTurns: 1,
      opponentTurns: 1,
      exploration: Math.SQRT2,
      base: { ...DEFAULT_PARAMS2 },
      rolloutOpponent: 'Heuristic 2 at its default parameters, in the opposite seat',
    });
    expect(Object.keys(d.params)).not.toContain('value');
    expect(d.paramsHash).toBe(R3_DEFAULT_HASH);
    expect(makeMcts2Bot({ sims: 32, value: undefined }).describe()).toEqual(d);
    const custom = { sims: 8, presets: ['default', { wKill: 2 }], depthTurns: 2, opponentTurns: 2, exploration: 0.5, base: { wFire: 1.5 } } as Partial<Mcts2Config>;
    expect(makeMcts2Bot(custom).describe().paramsHash).toBe(R3_CUSTOM_HASH);
    expect(makeMcts2Bot({ ...custom, value: undefined }).describe().paramsHash).toBe(R3_CUSTOM_HASH);
  });

  it('[VAL-007] with value the description lists the model hash and schema, and the rest of it is R3\'s', () => {
    const without = makeMcts2Bot({ sims: 8 }).describe();
    const d = makeMcts2Bot({ sims: 8, value: biased }).describe();
    expect(d.params.value).toEqual({ hash: biased.hash, schema: 1 });
    const { value: _v, ...rest } = d.params;
    expect(rest).toEqual(without.params);
  });

  it('[VAL-007] the parameter hash includes the model hash: two bots that differ only in the model differ, and so does value or not', () => {
    const hash = (value?: typeof biased): string => makeMcts2Bot({ sims: 8, ...(value ? { value } : {}) }).describe().paramsHash;
    expect(biased.hash).not.toBe(other.hash);
    expect(hash(biased)).not.toBe(hash(other));
    expect(hash(biased)).not.toBe(hash());
    expect(hash(biased)).toBe(hash(loadValueModel(modelJson({ bias: 1.5 }))));
  });

  it('[VAL-007] describe returns a copy: changing it changes neither the bot nor its hash', () => {
    const bot = makeMcts2Bot({ sims: 8, value: biased });
    (bot.describe().params.value as { hash: string }).hash = 'x';
    expect(bot.describe().params.value).toEqual({ hash: biased.hash, schema: 1 });
  });
});
