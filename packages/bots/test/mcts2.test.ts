import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenarioById } from '@asl/content';
import { redactState } from '@asl/rules';
import type { Action, GameState, SideId } from '@asl/engine';
import { heuristic2Bot, makeHeuristic2Bot, rngFor } from '../src';
import type { BotChoose, BotInit, BotRuntime } from '../src';
import { DEFAULT_PARAMS2 } from '../src/heuristic2/params';
import { DEFAULT_MCTS2_CONFIG, makeMcts2Bot } from '../src/search/mcts';
import type { Mcts2Bot, Mcts2Config, Mcts2Runtime } from '../src/search/mcts';
import { searchesIn, SEARCH_SCENARIOS } from '../src/search/scenarios';
import type { RolloutSpec } from '../src/search/sim';
import type { SearchSession } from '../src/search/stats';
import { advanceUntil, playMatch } from './harness';
import type { MatchRecord } from './harness';

afterEach(() => {
  vi.restoreAllMocks();
  recordServed = false;
  served.length = 0;
});

/**
 * `pAllInTurns` of the Heuristic 2 policy that answered each request, in order. Every policy built by anyone is wrapped, but
 * it only records while `recording` is on (the one test that needs it); `afterEach` turns it off and empties the list.
 */
const served: number[] = [];
let recordServed = false;
vi.mock('../src/heuristic2/policy', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/heuristic2/policy')>();
  return {
    ...original,
    createHeuristic2Policy: (...args: Parameters<typeof original.createHeuristic2Policy>) => {
      const policy = original.createHeuristic2Policy(...args);
      const tag = args[1].pAllInTurns;
      return (req: Parameters<typeof policy>[0]) => {
        if (recordServed) served.push(tag);
        return policy(req);
      };
    },
  };
});

/** SRC-005: the built-in `allin` preset, verbatim. */
const ALLIN = { wPathExposure: 0, pStopThreat: 1e9, pAllInTurns: 99, pManeuverSurplus: 99, wVetoRisk: 0, wLossRatio: 0 };

/** Plain H2 and mcts2 draw their tie-breaks from the same stream, so only the bots differ between two games. */
const sameRand = (seed: string, side: SideId): (() => number) => rngFor(seed, side, 'mcts2-test');

const sk7 = scenarioById('sk-s7')!;
const sides = sk7.sides.map((s) => s.side);
const attacker = sk7.firstSide;
const defender = sides.find((s) => s !== attacker)!;

type Rollout = NonNullable<Mcts2Runtime['rollout']>;

/** Which preset a rollout of the scripted injection simulates (the two built-ins of the default configuration). */
const presetOf = (spec: RolloutSpec): 'default' | 'allin' => (spec.preset.pAllInTurns === 99 ? 'allin' : 'default');

/** A rollout that costs nothing and values a preset: `allin` 1, `default` 0 (so `allin` is strictly better in every rollout). */
const favourAllin: Rollout = async (spec) => (presetOf(spec) === 'allin' ? 1 : 0);

/** A rollout that returns without playing anything: a value that depends on the preset and the rollout index only. */
const cheap: Rollout = async (spec) => (presetOf(spec) === 'allin' ? 0.5 : 0.25) + spec.rolloutIndex * 0.001;

/** `bot` on `seat` against plain H2, a whole game in `scenario` (or up to `stepCap` decisions); `onDecision` sees every decision. */
async function play(
  bot: BotRuntime,
  seat: SideId,
  seed: string,
  opts: { scenarioId?: string; stepCap?: number; onDecision?: Parameters<typeof playMatch>[0]['onDecision'] } = {},
): Promise<MatchRecord> {
  const sc = scenarioById(opts.scenarioId ?? 'sk-s7')!;
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === seat ? bot : heuristic2Bot;
  return playMatch({ scenario: sc, seed, bots, rngFactory: sameRand, stepCap: opts.stepCap, onDecision: opts.onDecision });
}

/** A mcts2 bot that keeps the sessions it starts, so a test can read their statistics. */
function recording(bot: Mcts2Bot): { bot: BotRuntime; sessions: SearchSession[] } {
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

/** The distinct own Player Turns in which `seat` made a decision, from the decisions of a game. */
function ownTurnsOf(seat: SideId): { onDecision: NonNullable<Parameters<typeof playMatch>[0]['onDecision']>; turns: Set<string> } {
  const turns = new Set<string>();
  return {
    turns,
    onDecision: (ev) => {
      if (ev.side === seat && ev.view.attacker === seat) turns.add(`${ev.view.turn}|${ev.view.attacker}`);
    },
  };
}

interface Position {
  init: BotInit;
  view: GameState;
  legal: Action[];
}

/** The first decision of an own Player Turn of `seat` from Player Turn `turn` on, in sk-s7, as the seat's view. */
async function position(seat: SideId, turn: number): Promise<Position> {
  const seed = 'm2-pos';
  const { engine, state } = await advanceUntil({
    scenario: sk7,
    seed,
    bots: { [attacker]: heuristic2Bot, [defender]: heuristic2Bot },
    until: (s) => s.attacker === seat && s.turn >= turn,
  });
  const owner = engine.currentDecision(state)!.owner;
  expect(owner).toBe(seat);
  return { init: { scenario: sk7, side: seat, engine, seed }, view: redactState(engine, state, seat), legal: engine.legalActions(state, seat) };
}

function req(p: Position, signal: AbortSignal = new AbortController().signal): BotChoose {
  return { view: p.view, legal: p.legal, rand: rngFor(p.init.seed, p.init.side, 'mcts2-test'), signal };
}

/** A clock that advances 1 ms per reading: with a 30 ms slice the search yields about every 30 engine actions. */
function ticking(): () => number {
  let t = 0;
  return () => ++t;
}

describe('mcts2 degenerate cases (SRC-005)', () => {
  it.each([
    ['sims 0', { sims: 0 }],
    ['the single preset default', { sims: 4, presets: ['default'] as Mcts2Config['presets'] }],
  ])('[SRC-005] with %s every decision equals plain H2 on the same game and seed, both seats', async (_name, config) => {
    for (const seat of [attacker, defender]) {
      const rolloutCalls = vi.fn(cheap);
      const { bot, sessions } = recording(makeMcts2Bot(config, { rollout: rolloutCalls }));
      const search = await play(bot, seat, 'm2-deg');
      const plain = await play(makeHeuristic2Bot(), seat, 'm2-deg');
      expect(search.winner).toBe(plain.winner);
      expect(search.actions.length).toBeGreaterThan(50);
      expect(search.actions).toEqual(plain.actions);
      expect(rolloutCalls).not.toHaveBeenCalled();
      expect(sessions[0]!.stats().searches).toBe(0);
    }
  }, 60_000);

  it('[SRC-005] with base parameters the degenerate bot equals plain H2 with the same base', async () => {
    const base = { ...ALLIN, wKill: 2.5 };
    const search = await play(makeMcts2Bot({ sims: 0, base }), attacker, 'm2-base');
    const plain = await play(makeHeuristic2Bot(base), attacker, 'm2-base');
    expect(search.actions).toEqual(plain.actions);
    const unbased = await play(makeHeuristic2Bot(), attacker, 'm2-base');
    expect(unbased.actions).not.toEqual(plain.actions);
  }, 60_000);
});

describe('mcts2 with a single preset (SRC-005)', () => {
  it.each([
    ['allin', ['allin'] as Mcts2Config['presets'], {}, ALLIN],
    ['an override vector', [{ wKill: 2.5, wFire: 1.2 }] as Mcts2Config['presets'], {}, { wKill: 2.5, wFire: 1.2 }],
    ['an override vector on top of base', [{ ...ALLIN, wKill: 2.5 }] as Mcts2Config['presets'], { wPathCover: 0.5, wKill: 1.1 }, { ...ALLIN, wPathCover: 0.5, wKill: 2.5 }],
  ])('[SRC-005] with only %s and sims >= 1 every decision equals H2 played with base + that preset, without a search, both seats', async (_name, presets, base, played) => {
    for (const seat of [attacker, defender]) {
      const rolloutCalls = vi.fn(cheap);
      const { bot, sessions } = recording(makeMcts2Bot({ sims: 4, presets, base }, { rollout: rolloutCalls }));
      const search = await play(bot, seat, 'm2-single');
      const plain = await play(makeHeuristic2Bot(played), seat, 'm2-single');
      expect(search.actions.length).toBeGreaterThan(50);
      expect(search.actions).toEqual(plain.actions);
      expect(rolloutCalls).not.toHaveBeenCalled();
      expect(sessions[0]!.stats()).toMatchObject({ searches: 0, rollouts: 0, presetCounts: {}, fallbacks: 0, swallowedErrors: 0 });
    }
    // The preset is not a no-op: it plays differently from plain H2 with the same base.
    const unplayed = await play(makeHeuristic2Bot(base), attacker, 'm2-single');
    const withPreset = await play(makeMcts2Bot({ sims: 4, presets, base }), attacker, 'm2-single');
    expect(withPreset.actions).not.toEqual(unplayed.actions);
  }, 120_000);

  it('[SRC-005] with sims 0 a single non-default preset is not played: plain H2 with base', async () => {
    const search = await play(makeMcts2Bot({ sims: 0, presets: ['allin'] }), attacker, 'm2-single0');
    const plain = await play(makeHeuristic2Bot(), attacker, 'm2-single0');
    expect(search.actions).toEqual(plain.actions);
  }, 60_000);

  it('[SRC-001] outside the search scenarios a single non-default preset is not played either: plain H2 with base', async () => {
    const lma2 = scenarioById('lma-2')!;
    const search = await play(makeMcts2Bot({ sims: 4, presets: ['allin'] }), lma2.firstSide, 'm2-single-fb', { scenarioId: 'lma-2', stepCap: 200 });
    const plain = await play(makeHeuristic2Bot(), lma2.firstSide, 'm2-single-fb', { scenarioId: 'lma-2', stepCap: 200 });
    expect(search.actions).toEqual(plain.actions);
  }, 60_000);
});

describe('mcts2 search per own Player Turn (SRC-005, SRC-002)', () => {
  it.each([attacker, defender])('[SRC-005] searches once at the first decision of each own Player Turn, %s, `sims` rollouts each', async (seat) => {
    const rollouts: RolloutSpec[] = [];
    const counting: Rollout = async (spec, run) => {
      rollouts.push(spec);
      return cheap(spec, run);
    };
    const { bot, sessions } = recording(makeMcts2Bot({}, { rollout: counting }));
    const own = ownTurnsOf(seat);
    const rec = await play(bot, seat, 'm2-turns', { onDecision: own.onDecision });
    const stats = sessions[0]!.stats();
    expect(rec.capped).toBe(false);
    expect(own.turns.size).toBeGreaterThanOrEqual(4);
    expect(stats.searches).toBe(own.turns.size); // at most one per own Player Turn, and every own Player Turn has one
    // SRC-002: exactly `sims` (the default, 16) rollouts per search.
    expect(stats.rollouts).toBe(16 * stats.searches);
    expect(rollouts.length).toBe(stats.rollouts);
    expect(Object.values(stats.presetCounts).reduce((a, b) => a + b, 0)).toBe(stats.searches);
    expect(stats.swallowedErrors).toBe(0);
    expect(stats.fallbacks).toBe(0);
    // Every rollout starts from a view of an own Player Turn and carries the search index of its search.
    expect(new Set(rollouts.map((r) => r.view.attacker))).toEqual(new Set([seat]));
    expect(new Set(rollouts.map((r) => r.searchIndex))).toEqual(new Set(Array.from({ length: stats.searches }, (_, i) => i)));
  }, 60_000);

  it('[SRC-005] picks the winning preset: it gets the most rollouts, is chosen, and is then played', async () => {
    const calls: string[] = [];
    const scripted: Rollout = async (spec, run) => {
      calls.push(presetOf(spec));
      return favourAllin(spec, run);
    };
    const { bot, sessions } = recording(makeMcts2Bot({ sims: 16 }, { rollout: scripted }));
    const search = await play(bot, attacker, 'm2-win');
    const stats = sessions[0]!.stats();
    expect(stats.searches).toBeGreaterThanOrEqual(4);
    expect(stats.presetCounts).toEqual({ allin: stats.searches });
    expect(calls.filter((c) => c === 'allin').length).toBeGreaterThan(calls.filter((c) => c === 'default').length);
    // `allin` chosen in every search and in force from the first search on (the attacker moves first): H2 with `allin` all game.
    const allin = await play(makeHeuristic2Bot(ALLIN), attacker, 'm2-win');
    expect(search.actions).toEqual(allin.actions);
  }, 60_000);

  it('[SRC-005] picks default when it is strictly better, and the next Player Turn searches again', async () => {
    const favourDefault: Rollout = async (spec) => (presetOf(spec) === 'default' ? 1 : 0);
    const { bot, sessions } = recording(makeMcts2Bot({ sims: 8 }, { rollout: favourDefault }));
    const search = await play(bot, attacker, 'm2-win2');
    expect(sessions[0]!.stats().presetCounts).toEqual({ default: sessions[0]!.stats().searches });
    const plain = await play(makeHeuristic2Bot(), attacker, 'm2-win2');
    expect(search.actions).toEqual(plain.actions);
  }, 60_000);

  it('[SRC-002] every rollout at index j of a search is asked of both presets first (common random numbers)', async () => {
    const seen: { preset: string; index: number; searchIndex: number }[] = [];
    const spy: Rollout = async (spec, run) => {
      seen.push({ preset: presetOf(spec), index: spec.rolloutIndex, searchIndex: spec.searchIndex });
      return cheap(spec, run);
    };
    const p = await position(attacker, 2);
    const s = await makeMcts2Bot({ sims: 6 }, { rollout: spy }).start(p.init);
    await s.choose(req(p));
    expect(seen.slice(0, 2).map((x) => `${x.preset}:${x.index}`)).toEqual(['default:0', 'allin:0']);
    for (const preset of ['default', 'allin']) {
      const indices = seen.filter((x) => x.preset === preset).map((x) => x.index);
      expect(indices).toEqual(indices.map((_, i) => i));
    }
    expect(seen).toHaveLength(6);
    expect(new Set(seen.map((x) => x.searchIndex))).toEqual(new Set([0]));
  });

  it('[SRC-005] the rollout gets the base parameters, the preset overrides, the opponent turns and the seat of the bot', async () => {
    const specs: RolloutSpec[] = [];
    const spy: Rollout = async (spec) => {
      specs.push(spec);
      return 0;
    };
    const p = await position(defender, 2);
    const base = { wFire: 1.25 };
    const s = await makeMcts2Bot({ sims: 2, base, presets: [{ wKill: 2 }, 'allin'], opponentTurns: 2 }, { rollout: spy }).start(p.init);
    await s.choose(req(p));
    expect(specs).toHaveLength(2);
    expect(specs[0]!.preset).toEqual({ wKill: 2 });
    expect(specs[1]!.preset).toEqual(ALLIN);
    for (const spec of specs) {
      expect(spec.base).toEqual(base);
      expect(spec.opponentTurns).toBe(2);
      expect(spec.init.side).toBe(defender);
      expect(spec.preset2).toBeUndefined();
      expect(spec.view).toBe(p.view);
    }
  });

  it('[SRC-005] the chosen preset plays until the next search; a search that failed puts the base policy back for its Player Turn', async () => {
    let searches = 0;
    const script: Rollout = async (spec, run) => {
      const search = spec.searchIndex;
      searches = Math.max(searches, search + 1);
      if (search === 1) throw new Error('second search fails');
      return favourAllin(spec, run);
    };
    const [first, second, third] = [await position(attacker, 2), await position(attacker, 3), await position(attacker, 4)];
    const s = await makeMcts2Bot({ sims: 2 }, { rollout: script }).start(first.init);
    recordServed = true;
    await s.choose(req(first));
    await s.choose(req(first)); // the same Player Turn: no new search, the same policy
    expect(served).toEqual([ALLIN.pAllInTurns, ALLIN.pAllInTurns]);
    served.length = 0;
    await s.choose(req(second));
    expect(served).toEqual([DEFAULT_PARAMS2.pAllInTurns]); // the failed search: plain base for the turn
    served.length = 0;
    await s.choose(req(third));
    expect(served).toEqual([ALLIN.pAllInTurns]); // the next Player Turn searches again
    expect(searches).toBe(3);
  });

  it('[SRC-005] depth 2 searches the ordered pairs: the smallest valid sims is 4 with 2 presets', async () => {
    const paths: string[] = [];
    const spy: Rollout = async (spec) => {
      paths.push(`${presetOf(spec)}>${presetOf({ ...spec, preset: spec.preset2! })}`);
      return 0;
    };
    const p = await position(attacker, 2);
    const s = await makeMcts2Bot({ sims: 4, depthTurns: 2 }, { rollout: spy }).start(p.init);
    await s.choose(req(p));
    expect([...paths].sort()).toEqual(['allin>allin', 'allin>default', 'default>allin', 'default>default']);
    expect((s as SearchSession).stats().rollouts).toBe(4);
  });

  it('[SRC-005] a real depth-2 search (real rollouts) runs exactly sims rollouts and plays a legal action', async () => {
    const p = await position(attacker, 2);
    const s = await makeMcts2Bot({ sims: 4, depthTurns: 2 }).start(p.init);
    const a = await s.choose(req(p));
    expect(p.legal).toContain(a);
    const stats = (s as SearchSession).stats();
    expect(stats.searches).toBe(1);
    expect(stats.rollouts).toBe(4);
  }, 120_000);
});

describe('mcts2 with real rollouts', () => {
  it('[SRC-002] two separate bot instances give the same action for the same view, seat and seed (reproducible)', async () => {
    const p = await position(attacker, 3);
    const ask = async (): Promise<{ action: Action; rollouts: number }> => {
      const s = await makeMcts2Bot({ sims: 4 }).start(p.init);
      const action = await s.choose(req(p));
      return { action, rollouts: (s as SearchSession).stats().rollouts };
    };
    const first = await ask();
    const second = await ask();
    expect(second.action).toEqual(first.action);
    expect(first.rollouts).toBe(4);
    expect(p.legal).toContain(first.action);
  }, 120_000);

  it('[SRC-006] as the defender it completes a game, searches in its own Player Turns, and values the position for its own seat', async () => {
    const { bot, sessions } = recording(makeMcts2Bot({ sims: 2 }));
    const own = ownTurnsOf(defender);
    const rec = await play(bot, defender, 'm2-def', { onDecision: own.onDecision });
    const stats = sessions[0]!.stats();
    expect(rec.capped).toBe(false);
    expect(rec.winner).not.toBeNull();
    expect(stats.searches).toBe(own.turns.size);
    expect(stats.searches).toBeGreaterThanOrEqual(3);
    expect(stats.rollouts).toBe(2 * stats.searches);
    expect(stats.swallowedErrors).toBe(0);
  }, 180_000);

  it('[SRC-006] the rollouts are played for the seat of the bot: its own view starts every rollout', async () => {
    const seats = new Set<SideId>();
    const spy: Rollout = async (spec) => {
      seats.add(spec.init.side);
      expect(spec.view.attacker).toBe(spec.init.side);
      return 0;
    };
    const p = await position(defender, 2);
    const s = await makeMcts2Bot({ sims: 2 }, { rollout: spy }).start(p.init);
    await s.choose(req(p));
    expect(seats).toEqual(new Set([defender]));
  });
});

describe('mcts2 truncated rollouts (SRC-007)', () => {
  it('[SRC-007] a rollout that stops early (action cap) is counted as truncated, and a normal one is not', async () => {
    const p = await position(attacker, 3);
    const capped = (await makeMcts2Bot({ sims: 2 }, { maxRolloutActions: 3 }).start(p.init)) as SearchSession;
    await capped.choose(req(p));
    expect(capped.stats()).toMatchObject({ searches: 1, rollouts: 2, truncatedRollouts: 2 });
    const normal = (await makeMcts2Bot({ sims: 2 }).start(p.init)) as SearchSession;
    await normal.choose(req(p));
    expect(normal.stats()).toMatchObject({ searches: 1, rollouts: 2, truncatedRollouts: 0 });
  }, 120_000);

  it('[SRC-007] the truncation count is of completed searches only and starts at 0', async () => {
    const p = await position(attacker, 3);
    const s = (await makeMcts2Bot({ sims: 2 }, { rollout: cheap }).start(p.init)) as SearchSession;
    expect(s.stats().truncatedRollouts).toBe(0);
    await s.choose(req(p));
    expect(s.stats().truncatedRollouts).toBe(0); // an injected rollout never truncates
  });
});

describe('mcts2 fallback (SRC-001)', () => {
  it('[SRC-001] in lma-2 every decision equals plain H2 and the fallback counter equals the number of decisions', async () => {
    const lma2 = scenarioById('lma-2')!;
    const seat = lma2.firstSide;
    const rolloutCalls = vi.fn(cheap);
    const { bot, sessions } = recording(makeMcts2Bot({ base: { wFire: 1.1 } }, { rollout: rolloutCalls }));
    const search = await play(bot, seat, 'm2-lma2', { scenarioId: 'lma-2', stepCap: 300 });
    const plain = await play(makeHeuristic2Bot({ wFire: 1.1 }), seat, 'm2-lma2', { scenarioId: 'lma-2', stepCap: 300 });
    const stats = sessions[0]!.stats();
    expect(search.actions).toEqual(plain.actions);
    expect(stats.decisions).toBeGreaterThan(20);
    expect(stats.fallbacks).toBe(stats.decisions);
    expect(stats.searches).toBe(0);
    expect(rolloutCalls).not.toHaveBeenCalled();
  }, 60_000);

  it('[SRC-001] in a search scenario no decision is counted as a fallback', async () => {
    const { bot, sessions } = recording(makeMcts2Bot({ sims: 2 }, { rollout: cheap }));
    await play(bot, attacker, 'm2-nofb', { stepCap: 120 });
    const stats = sessions[0]!.stats();
    expect(stats.decisions).toBeGreaterThan(20);
    expect(stats.fallbacks).toBe(0);
  }, 60_000);
});

describe('mcts2 description and statistics (SRC-007)', () => {
  it('[SRC-007] describe lists the whole configuration and states the rollout opponent', () => {
    const d = makeMcts2Bot({ sims: 8, presets: ['default', { wKill: 2 }], depthTurns: 2, opponentTurns: 2, exploration: 0.5, base: { wFire: 1.5 } }).describe();
    expect(d.params).toMatchObject({
      sims: 8,
      depthTurns: 2,
      opponentTurns: 2,
      exploration: 0.5,
      presets: [
        { name: 'default', overrides: {} },
        { name: 'custom1', overrides: { wKill: 2 } },
      ],
    });
    expect((d.params.base as Record<string, unknown>).wFire).toBe(1.5);
    expect(Object.keys(d.params.base as object).sort()).toEqual(Object.keys(DEFAULT_PARAMS2).sort());
    expect(String(d.params.rolloutOpponent)).toMatch(/Heuristic 2 at its default parameters/);
    expect(d.paramsHash).toMatch(/^[0-9a-f]+$/);
  });

  it('[SRC-007] the parameter hash covers every part of the configuration', () => {
    const hash = (c: Partial<Mcts2Config>): string => makeMcts2Bot(c).describe().paramsHash;
    const reference = hash({});
    expect(hash({ sims: 33 })).not.toBe(reference);
    expect(hash({ sims: 8 })).not.toBe(hash({ sims: 16 }));
    expect(hash({ presets: ['default', { wKill: 2 }] })).not.toBe(reference);
    expect(hash({ presets: ['default', { wKill: 2 }] })).not.toBe(hash({ presets: ['default', { wKill: 3 }] }));
    expect(hash({ depthTurns: 2, sims: 16 })).not.toBe(reference);
    expect(hash({ opponentTurns: 2 })).not.toBe(reference);
    expect(hash({ exploration: 1 })).not.toBe(reference);
    expect(hash({ base: { wFire: 1.5 } })).not.toBe(reference);
    expect(hash({ presets: ['allin', 'default'] })).not.toBe(reference);
    // An override vector equal to a built-in is the same configuration of the search; only the name differs, and it is in the hash.
    expect(hash({ presets: ['default', ALLIN] })).not.toBe(reference);
    // The hash does not depend on the key order of the configuration, and differs from plain Heuristic 2.
    expect(hash({ sims: 8, exploration: 1 })).toBe(hash({ exploration: 1, sims: 8 }));
    expect(reference).not.toBe(heuristic2Bot.describe().paramsHash);
  });

  it('[SRC-007] reading the statistics, or not, does not change a single action', async () => {
    const withReading = recording(makeMcts2Bot({ sims: 6 }, { rollout: cheap }));
    const reads: number[] = [];
    const spying: BotRuntime = {
      ...withReading.bot,
      start: async (init) => {
        const s = (await withReading.bot.start(init)) as SearchSession;
        return {
          choose: async (r) => {
            const a = await s.choose(r);
            const st = s.stats();
            reads.push(st.searches);
            st.searches = 999; // a caller scribbling on its copy
            st.presetCounts.allin = 999;
            return a;
          },
          dispose: () => s.dispose(),
        };
      },
    };
    const reading = await play(spying, attacker, 'm2-stat');
    const silent = await play(makeMcts2Bot({ sims: 6 }, { rollout: cheap }), attacker, 'm2-stat');
    expect(reads.length).toBeGreaterThan(50);
    expect(reading.actions).toEqual(silent.actions);
    const stats = withReading.sessions[0]!.stats();
    expect(stats.searches).toBeLessThan(999);
    expect(stats.presetCounts.allin ?? 0).toBeLessThan(999);
  }, 60_000);

  it('[SRC-007] the wall clock only fills wallMs: a wild clock changes no action', async () => {
    let t = 0;
    const wild = (): number => (t += Math.floor(1000 * Math.sin(t + 1)) + 1001);
    const { bot, sessions } = recording(makeMcts2Bot({ sims: 6 }, { rollout: cheap, now: wild, sliceMs: Infinity }));
    const a = await play(bot, attacker, 'm2-clock');
    const b = await play(makeMcts2Bot({ sims: 6 }, { rollout: cheap }), attacker, 'm2-clock');
    expect(a.actions).toEqual(b.actions);
    expect(sessions[0]!.stats().wallMs).not.toBe(0);
  }, 60_000);

  it('[SRC-007] wallMs is the clock time spent in searches; statistics are per game and a copy', async () => {
    let t = 0;
    const now = (): number => (t += 10);
    const p = await position(attacker, 2);
    const s = (await makeMcts2Bot({ sims: 2 }, { rollout: cheap, now, sliceMs: Infinity }).start(p.init)) as SearchSession;
    expect(s.stats()).toEqual({ decisions: 0, searches: 0, rollouts: 0, wallMs: 0, presetCounts: {}, fallbacks: 0, swallowedErrors: 0, unequalDecisions: 0, lastError: null, truncatedRollouts: 0 });
    await s.choose(req(p));
    expect(s.stats()).toMatchObject({ decisions: 1, searches: 1, rollouts: 2, wallMs: 10 });
    expect(s.stats().presetCounts).toEqual({ allin: 1 });
    const other = (await makeMcts2Bot({ sims: 2 }, { rollout: cheap }).start(p.init)) as SearchSession;
    expect(other.stats().searches).toBe(0);
  });

  it('[SRC-007] a second decision in the same Player Turn is no search; the next Player Turn searches again', async () => {
    const p = await position(attacker, 2);
    const s = (await makeMcts2Bot({ sims: 2 }, { rollout: cheap }).start(p.init)) as SearchSession;
    await s.choose(req(p));
    await s.choose(req(p));
    expect(s.stats()).toMatchObject({ decisions: 2, searches: 1, rollouts: 2 });
    const later = await position(attacker, 3);
    await s.choose(req(later));
    expect(s.stats()).toMatchObject({ decisions: 3, searches: 2, rollouts: 4 });
  });

  it('[SRC-007] errors inside a search are counted, remembered, and the decision falls back to plain H2', async () => {
    const failing: Rollout = async () => {
      throw new Error('rollout boom');
    };
    const { bot, sessions } = recording(makeMcts2Bot({ sims: 4 }, { rollout: failing }));
    const own = ownTurnsOf(attacker);
    const search = await play(bot, attacker, 'm2-err', { onDecision: own.onDecision });
    const plain = await play(makeHeuristic2Bot(), attacker, 'm2-err');
    const stats = sessions[0]!.stats();
    expect(search.actions).toEqual(plain.actions);
    expect(stats.swallowedErrors).toBe(own.turns.size);
    expect(stats.searches).toBe(own.turns.size);
    expect(stats.lastError).toContain('rollout boom');
    expect(stats.presetCounts).toEqual({});
  }, 60_000);

  it.each([[NaN], [Infinity]])('[SRC-007] a rollout value of %s is a swallowed error, not a silent choice', async (value) => {
    const p = await position(attacker, 2);
    const s = (await makeMcts2Bot({ sims: 2 }, { rollout: async () => value }).start(p.init)) as SearchSession;
    const a = await s.choose(req(p));
    const plain = await (await makeHeuristic2Bot().start(p.init)).choose(req(p));
    expect(a).toEqual(plain);
    expect(s.stats()).toMatchObject({ searches: 1, swallowedErrors: 1 });
    expect(s.stats().lastError).toMatch(/finite/);
  });

  it('[SRC-007] a search that failed is not repeated within the Player Turn, the next Player Turn searches again', async () => {
    let calls = 0;
    const flaky: Rollout = async (spec, run) => {
      if (calls++ === 0) throw new Error('once');
      return cheap(spec, run);
    };
    const p = await position(attacker, 2);
    const s = (await makeMcts2Bot({ sims: 2 }, { rollout: flaky }).start(p.init)) as SearchSession;
    await s.choose(req(p));
    await s.choose(req(p));
    expect(s.stats()).toMatchObject({ searches: 1, swallowedErrors: 1, rollouts: 0 });
    await s.choose(req(await position(attacker, 3)));
    expect(s.stats()).toMatchObject({ searches: 2, swallowedErrors: 1, rollouts: 2 });
  });
});

describe('mcts2 default configuration (SRC-008)', () => {
  it('[SRC-008] the default configuration is one constant: sims 16 (the validated primary budget, SEA-006), default and allin, depth 1, one opponent turn, sqrt(2)', () => {
    expect(DEFAULT_MCTS2_CONFIG).toEqual({ sims: 16, presets: ['default', 'allin'], depthTurns: 1, opponentTurns: 1, exploration: Math.SQRT2, base: {} });
    expect(Object.isFrozen(DEFAULT_MCTS2_CONFIG)).toBe(true);
    expect(Object.isFrozen(DEFAULT_MCTS2_CONFIG.presets)).toBe(true);
  });

  it('[SRC-008] a bot built without a configuration describes the default one, with the hash of the explicit default', () => {
    const bot = makeMcts2Bot();
    const d = bot.describe();
    expect(bot.id).toBe('mcts2');
    expect(d.params).toMatchObject({
      sims: 16,
      depthTurns: 1,
      opponentTurns: 1,
      exploration: Math.SQRT2,
      presets: [
        { name: 'default', overrides: {} },
        { name: 'allin', overrides: ALLIN },
      ],
    });
    expect(d.paramsHash).toBe(makeMcts2Bot({ ...DEFAULT_MCTS2_CONFIG, presets: [...DEFAULT_MCTS2_CONFIG.presets] }).describe().paramsHash);
    expect(d.paramsHash).toBe(makeMcts2Bot({}).describe().paramsHash);
    expect(makeMcts2Bot({ sims: undefined, presets: undefined }).describe().paramsHash).toBe(d.paramsHash);
  });

  it('[SRC-008] describe returns a copy: changing it changes neither the bot nor the default', () => {
    const bot = makeMcts2Bot();
    (bot.describe().params as { sims: number }).sims = 1;
    expect(bot.describe().params.sims).toBe(16);
    expect(DEFAULT_MCTS2_CONFIG.sims).toBe(16);
  });
});

describe('mcts2 application interface (SRC-009)', () => {
  it('[SRC-009] the package index exports the factories, the defaults, searchesIn and the statistics type', async () => {
    const index = await import('../src');
    expect(index.makeMcts2Bot).toBe(makeMcts2Bot);
    expect(index.DEFAULT_MCTS2_CONFIG).toBe(DEFAULT_MCTS2_CONFIG);
    expect(index.searchesIn).toBe(searchesIn);
    expect(typeof index.makeGreedy2Bot).toBe('function');
    expect(index.DEFAULT_GREEDY2_CONFIG.k).toBe(3);
    const bot: import('../src').Mcts2Bot = index.makeMcts2Bot({ sims: 8 });
    const stats: import('../src').SearchStats = (await bot.start({ scenario: sk7, side: attacker, engine: (await position(attacker, 2)).init.engine, seed: 'x' })).stats();
    expect(stats.searches).toBe(0);
    // SEA-006: delivered, registered after R3 acceptance (the identity is covered by mcts2-registry.test.ts).
    expect(Object.keys(index.BOTS)).toContain('mcts2');
    expect(Object.keys(index.BOTS)).not.toContain('greedy2');
  });

  it('[SRC-009] makeMcts2Bot({sims: 8}) reports sims 8; searchesIn is true exactly for the search scenarios', () => {
    expect(makeMcts2Bot({ sims: 8 }).describe().params.sims).toBe(8);
    expect(searchesIn('sk-s7')).toBe(true);
    expect(searchesIn('lma-4')).toBe(false);
    expect(searchesIn(scenarioById('sk-s7')!)).toBe(true);
    expect(searchesIn(scenarioById('lma-4')!)).toBe(false);
    expect(searchesIn('no-such-scenario')).toBe(false);
    const all = ['sk-s7', 'sk-s8', 'sk-s19', 'sk-s28', 'sk-s29', 'sk-s31', 'sk-s33', 'lma-6', 'lma-7', 'lma-8', 'lma-9', 'lma-10', 'demo-crossroads', 'demo-armor'];
    expect(SEARCH_SCENARIOS.filter(searchesIn).sort()).toEqual([...all].sort());
  });

  it('[SRC-009] the same action with a 30 ms slice (forced yields) and with none', async () => {
    const p = await position(attacker, 3);
    const yielding = vi.spyOn(globalThis, 'setTimeout');
    const sliced = await (await makeMcts2Bot({ sims: 2 }, { now: ticking() }).start(p.init)).choose(req(p));
    expect(yielding.mock.calls.length).toBeGreaterThan(2);
    yielding.mockClear();
    const unsliced = await (await makeMcts2Bot({ sims: 2 }, { sliceMs: Infinity }).start(p.init)).choose(req(p));
    const zero = await (await makeMcts2Bot({ sims: 2 }, { sliceMs: 0, now: ticking() }).start(p.init)).choose(req(p));
    expect(unsliced).toEqual(sliced);
    expect(zero).toEqual(sliced);
  }, 120_000);

  it('[SRC-009] the abort signal is checked at a yield: choose rejects with an AbortError and nothing is counted as an error', async () => {
    const p = await position(attacker, 3);
    const controller = new AbortController();
    const s = (await makeMcts2Bot({ sims: 4 }, { now: ticking() }).start(p.init)) as SearchSession;
    const pending = s.choose(req(p, controller.signal));
    setTimeout(() => controller.abort(), 0);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    // An aborted search leaves no trace in the search counters; only the decision asked is counted.
    expect(s.stats()).toMatchObject({ decisions: 1, searches: 0, rollouts: 0, truncatedRollouts: 0, swallowedErrors: 0, lastError: null, presetCounts: {} });
  }, 120_000);

  it('[SRC-009] an aborted search is retried by the next choose, and the retry equals an undisturbed search', async () => {
    const p = await position(attacker, 3);
    const controller = new AbortController();
    const s = (await makeMcts2Bot({ sims: 2 }, { now: ticking() }).start(p.init)) as SearchSession;
    const pending = s.choose(req(p, controller.signal));
    setTimeout(() => controller.abort(), 0);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    const retried = await s.choose(req(p));
    const fresh = await (await makeMcts2Bot({ sims: 2 }, { sliceMs: Infinity }).start(p.init)).choose(req(p));
    expect(retried).toEqual(fresh);
    // `decisions` counts the aborted choose and its retry; the rollouts are those of the search that completed.
    expect(s.stats()).toMatchObject({ decisions: 2, searches: 1, rollouts: 2 });
  }, 120_000);

  it('[SRC-009] with yielding disabled a signal that is already aborted does not stop the search (the arena)', async () => {
    const p = await position(attacker, 3);
    const controller = new AbortController();
    controller.abort();
    const s = await makeMcts2Bot({ sims: 2 }, { sliceMs: Infinity, rollout: cheap }).start(p.init);
    expect(p.legal).toContain(await s.choose(req(p, controller.signal)));
  });

  it('[SRC-009] a negative or NaN slice is rejected when the bot is built', () => {
    expect(() => makeMcts2Bot({}, { sliceMs: -1 })).toThrow(/sliceMs/);
    expect(() => makeMcts2Bot({}, { sliceMs: NaN })).toThrow(/sliceMs/);
  });
});

describe('mcts2 configuration validation (SRC-002, SEA-001)', () => {
  it.each([
    ['sims below the preset count', { sims: 1 }, /sims/],
    ['sims below the preset count at depth 2', { sims: 3, depthTurns: 2 as const }, /sims/],
    ['sims a string', { sims: '8' }, /sims/],
    ['sims NaN', { sims: NaN }, /sims/],
    ['sims negative', { sims: -2 }, /sims/],
    ['sims fractional', { sims: 2.5 }, /sims/],
    ['sims infinite', { sims: Infinity }, /sims/],
    ['depthTurns 3', { depthTurns: 3 }, /depthTurns/],
    ['opponentTurns 0', { opponentTurns: 0 }, /opponentTurns/],
    ['opponentTurns fractional', { opponentTurns: 1.5 }, /opponentTurns/],
    ['opponentTurns a string', { opponentTurns: '1' }, /opponentTurns/],
    ['exploration negative', { exploration: -1 }, /exploration/],
    ['exploration NaN', { exploration: NaN }, /exploration/],
    ['exploration a string', { exploration: '1' }, /exploration/],
    ['an unknown key', { simz: 8 }, /simz/],
    ['empty presets', { presets: [] }, /presets/],
    ['presets not an array', { presets: 'default' }, /presets/],
    ['an unknown preset name', { presets: ['default', 'bogus'] }, /bogus/],
    ['a preset that is null', { presets: ['default', null] }, /presets/],
    ['a preset that is an array', { presets: ['default', ['allin']] }, /presets/],
    ['an unknown override key', { presets: ['default', { wFyre: 1 }] }, /wFyre/],
    ['an override that is a string', { presets: ['default', { wFire: '1' }] }, /wFire/],
    ['an override that is NaN', { presets: ['default', { wFire: NaN }] }, /wFire/],
    ['an override that is Infinity', { presets: ['default', { wFire: Infinity }] }, /wFire/],
    ['an override that is undefined', { presets: ['default', { wFire: undefined }] }, /wFire/],
    ['an inherited override key', { presets: ['default', { toString: 1 }] }, /toString/],
    ['an unknown base key', { base: { nope: 1 } }, /nope/],
    ['a base value that is a string', { base: { wFire: '1' } }, /wFire/],
    ['a base value that is NaN', { base: { wFire: NaN } }, /wFire/],
    ['a base that is not an object', { base: 3 }, /base/],
  ])('[SEA-001] rejects %s, naming it, when the bot is built', (_name, config, message) => {
    expect(() => makeMcts2Bot(config as unknown as Partial<Mcts2Config>)).toThrow(message);
  });

  it('[SEA-001] valid configurations are accepted: sims 0, one preset, override vectors, built-in names', () => {
    expect(() => makeMcts2Bot({ sims: 0 })).not.toThrow();
    expect(() => makeMcts2Bot({ presets: ['default'], sims: 1 })).not.toThrow();
    expect(() => makeMcts2Bot({ presets: [{ wFire: 1.5 }, 'allin', {}], sims: 3 })).not.toThrow();
    expect(() => makeMcts2Bot({ sims: 4, depthTurns: 2 })).not.toThrow();
    expect(() => makeMcts2Bot({ base: { wFire: 1.5 }, exploration: 0, opponentTurns: 3 })).not.toThrow();
  });

  it('[SEA-001] a bad override is never silently dropped: it is not merged away into the default parameters', () => {
    expect(() => makeMcts2Bot({ presets: ['default', { wFire: '2' } as never] })).toThrow();
    const ok = makeMcts2Bot({ presets: ['default', { wFire: 2 }] }).describe();
    expect((ok.params.presets as { overrides: unknown }[])[1]!.overrides).toEqual({ wFire: 2 });
  });
});
