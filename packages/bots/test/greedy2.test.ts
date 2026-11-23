import { afterEach, describe, expect, it, vi } from 'vitest';
import { newGame, scenarioById } from '@asl/content';
import { Engine, seedRng } from '@asl/engine';
import type { Action, GameState, SideId } from '@asl/engine';
import { heuristic2Bot, rngFor } from '../src';
import type { BotChoose, BotInit, BotRuntime } from '../src';
import { mergeParams2 } from '../src/heuristic2/params';
import { createHeuristic2Policy } from '../src/heuristic2/policy';
import { DEFAULT_GREEDY2_CONFIG, makeGreedy2Bot, selectBest } from '../src/search/greedy';
import type { Greedy2Bot } from '../src/search/greedy';
import { rolloutSeed } from '../src/search/seeds';
import { unequalShare } from '../src/search/stats';
import type { SearchSession, SearchStats } from '../src/search/stats';
import { advanceUntil, playMatch } from './harness';
import type { MatchRecord } from './harness';

afterEach(() => vi.restoreAllMocks());

/** Plain H2 and greedy2 draw their tie-breaks from the same stream, so only the bots differ between two games. */
const sameRand = (seed: string, side: SideId): (() => number) => rngFor(seed, side, 'greedy2-test');

const sk7 = scenarioById('sk-s7')!;
const sides = sk7.sides.map((s) => s.side);
const attacker = sk7.firstSide;
const defender = sides.find((s) => s !== attacker)!;

/** `bot` on `seat` against plain H2, a whole game in `scenario` (or up to `stepCap` decisions). */
async function play(bot: BotRuntime, seat: SideId, seed: string, scenarioId = 'sk-s7', stepCap?: number): Promise<MatchRecord> {
  const sc = scenarioById(scenarioId)!;
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === seat ? bot : heuristic2Bot;
  return playMatch({ scenario: sc, seed, bots, rngFactory: sameRand, stepCap });
}

/** A greedy2 bot that keeps the sessions it starts, so a test can read their statistics. */
function recording(bot: Greedy2Bot): { bot: BotRuntime; sessions: SearchSession[] } {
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

interface Position {
  init: BotInit;
  /** The state before a decision of `init.side`, which is the view in a search scenario (rng aside). */
  view: GameState;
  legal: Action[];
}

/** A position of sk-s7 reached by H2 against H2, at the first decision of `seat` after `events` events with at least `minLegal` options. */
async function position(seat: SideId, events: number, minLegal: number): Promise<Position> {
  const seed = 'g2-pos';
  const { engine, state } = await advanceUntil({
    scenario: sk7,
    seed,
    bots: { [attacker]: heuristic2Bot, [defender]: heuristic2Bot },
    until: (s) => {
      if (s.seq < events || s.attacker !== seat) return false;
      return s.phase === 'MPh' || s.phase === 'PFPh';
    },
  });
  const owner = engine.currentDecision(state)!.owner;
  const legal = engine.legalActions(state, owner);
  expect(owner).toBe(seat);
  expect(legal.length).toBeGreaterThanOrEqual(minLegal);
  return { init: { scenario: sk7, side: seat, engine, seed }, view: state, legal };
}

function req(p: Position, legal = p.legal): BotChoose {
  return { view: p.view, legal, rand: rngFor(p.init.seed, p.init.side, 'greedy2-test'), signal: new AbortController().signal };
}

/** The evaluator that answers `script[0], script[1], ...` in call order, then starts over. */
function scripted(script: number[]): { evaluate: () => number; calls: () => number } {
  let n = 0;
  return { evaluate: () => script[n++ % script.length]!, calls: () => n };
}

/** What Heuristic 2 plays from `p` with the first `skip` actions removed from `legal`, each time with a fresh session. */
function h2Ranking(p: Position, count: number): Action[] {
  const out: Action[] = [];
  let legal = p.legal;
  for (let i = 0; i < count; i++) {
    const a = createHeuristic2Policy(p.init, mergeParams2())(req(p, legal));
    out.push(a);
    legal = legal.filter((x) => x !== a);
  }
  return out;
}

describe('selectBest', () => {
  it('[SRC-004] returns the index of the highest value and the first index among equal ones', () => {
    expect(selectBest([0.1, 0.5, 0.2])).toBe(1);
    expect(selectBest([0.3, 0.3, 0.3])).toBe(0);
    expect(selectBest([0.1, 0.5, 0.5])).toBe(1);
    expect(selectBest([-1, -0.5, -0.9])).toBe(1);
    expect(selectBest([0.7])).toBe(0);
  });
});

describe('greedy2 selection (SRC-004)', () => {
  it('[SRC-004] takes the best valued of the K best candidates of H2, in H2 order on ties', async () => {
    const p = await position(attacker, 60, 3);
    const [a1, a2, a3] = h2Ranking(p, 3);
    const choose = async (script: number[]): Promise<Action> => {
      const s = await makeGreedy2Bot({ k: 3 }, { evaluate: scripted(script).evaluate }).start(p.init);
      return s.choose(req(p));
    };
    expect(await choose([0, 0, 0])).toBe(a1); // all equal: the first candidate of H2's order
    expect(await choose([0.1, 0.4, 0.2])).toBe(a2);
    expect(await choose([0.1, 0.2, 0.9])).toBe(a3);
    expect(await choose([0.2, 0.5, 0.5])).toBe(a2); // tie for the best: the earlier of the two
    expect(await choose([0.5, 0.1, 0.9])).toBe(a3);
    expect(new Set([a1, a2, a3]).size).toBe(3);
  });

  it('[SRC-004] the candidates are the K best only: K 2 never plays the third', async () => {
    const p = await position(attacker, 60, 3);
    const [, a2] = h2Ranking(p, 3);
    const s = await makeGreedy2Bot({ k: 2 }, { evaluate: scripted([0.1, 0.9, 5]).evaluate }).start(p.init);
    expect(await s.choose(req(p))).toBe(a2);
    expect(s.stats().searches).toBe(1);
  });

  it('[SRC-004] a decision with fewer legal actions than K evaluates what there is', async () => {
    const p = await position(attacker, 60, 3);
    const two = p.legal.slice(0, 2);
    const ev = scripted([0, 0]);
    const s = await makeGreedy2Bot({ k: 3 }, { evaluate: ev.evaluate }).start(p.init);
    const a = await s.choose(req(p, two));
    expect(two).toContain(a);
    expect(ev.calls()).toBe(2);
    const one = await (await makeGreedy2Bot({ k: 3 }, { evaluate: ev.evaluate }).start(p.init)).choose(req(p, p.legal.slice(0, 1)));
    expect(one).toBe(p.legal[0]);
    expect(ev.calls()).toBe(2); // a single legal action is not searched
  });

  it('[SRC-004] with K 1 every action equals plain H2 on the same game and seed, in both seats', async () => {
    for (const seat of [attacker, defender]) {
      const { bot, sessions } = recording(makeGreedy2Bot({ k: 1 }));
      const plain = await play(heuristic2Bot, seat, 'k1');
      const greedy = await play(bot, seat, 'k1');
      expect(plain.capped).toBe(false);
      expect(greedy.actions.length).toBeGreaterThan(50);
      expect(greedy.actions).toEqual(plain.actions);
      expect(sessions[0]!.stats().searches).toBe(0);
      expect(sessions[0]!.stats().decisions).toBe(greedy.sides[seat]!.actions);
    }
  });

  it('[SRC-004] with K 3 it evaluates 3 candidates in a decision with 3 and never more', async () => {
    const calls: number[] = [];
    let n = 0;
    const bot = makeGreedy2Bot({ k: 3 }, { evaluate: () => (n++, 0) });
    const sessions: SearchSession[] = [];
    const counting: BotRuntime = {
      ...bot,
      start: async (init) => {
        const s = await bot.start(init);
        sessions.push(s);
        return { ...s, choose: async (r) => { n = 0; const a = await s.choose(r); calls.push(n); return a; } };
      },
    };
    const rec = await play(counting, attacker, 'k3-count');
    expect(rec.capped).toBe(false);
    expect(Math.max(...calls)).toBe(3);
    expect(calls.every((c) => c === 0 || (c >= 2 && c <= 3))).toBe(true);
    const st = sessions[0]!.stats();
    expect(st.searches).toBe(calls.filter((c) => c > 0).length);
    expect(st.decisions).toBe(calls.length);
  });

  it('[SRC-004] reports how often the candidates\' values were not all equal', async () => {
    const p = await position(attacker, 60, 3);
    const run = async (script: number[]): Promise<SearchStats> => {
      const s = await makeGreedy2Bot({ k: 3 }, { evaluate: scripted(script).evaluate }).start(p.init);
      await s.choose(req(p));
      await s.choose(req(p));
      return s.stats();
    };
    const flat = await run([0.2, 0.2, 0.2]);
    expect(flat.searches).toBe(2);
    expect(flat.unequalDecisions).toBe(0);
    expect(unequalShare(flat)).toBe(0);
    const spread = await run([0.2, 0.2, 0.3, 0.1, 0.1, 0.1]); // the first decision differs, the second does not
    expect(spread.unequalDecisions).toBe(1);
    expect(unequalShare(spread)).toBe(0.5);
    expect(unequalShare(await run([0, 1, 2]))).toBe(1);
  });

  it('[SRC-004] a real game reports a share between 0 and 1 and the unequal decisions are a part of the searches', async () => {
    const { bot, sessions } = recording(makeGreedy2Bot());
    const rec = await play(bot, attacker, 'share');
    expect(rec.capped).toBe(false);
    expect(rec.actions).not.toEqual((await play(heuristic2Bot, attacker, 'share')).actions); // K 3 plays differently from H2 somewhere
    const st = sessions[0]!.stats();
    expect(st.searches).toBeGreaterThan(0);
    expect(st.unequalDecisions).toBeGreaterThan(0);
    expect(st.unequalDecisions).toBeLessThanOrEqual(st.searches);
    expect(unequalShare(st)).toBeGreaterThan(0);
    expect(unequalShare(st)).toBeLessThanOrEqual(1);
  });
});

describe('greedy2 candidates over a game (SRC-004)', () => {
  it('[SRC-004] the candidate of rank r is what the r-th independent Heuristic 2 session plays with the better ones removed, at every decision', async () => {
    // A tight loop cap makes the memory of each session matter: sessions that shared one memory would reach the cap sooner.
    const base = { maxActionsPerPhase: 4 };
    const params = mergeParams2(base);
    const seat = attacker;
    const seed = 'ranks';
    const { engine, state: s0 } = newGame(sk7, seed, { los: 'grid' });
    const init: BotInit = { scenario: sk7, side: seat, engine, seed };
    let n = 0;
    const session = await makeGreedy2Bot({ k: 3, base }, { evaluate: () => n++ }).start(init); // the last candidate has the highest value
    const ranks = [0, 1, 2].map(() => createHeuristic2Policy(init, params));
    const sessionRand = rngFor(seed, seat, 'ranks-test');
    const oracleRand = rngFor(seed, seat, 'ranks-test'); // the first policy draws what plain H2 draws
    const altRand = rngFor(seed, seat, 'greedy2-alt'); // the documented generator of the ranks after the first
    const opponent = createHeuristic2Policy({ ...init, side: defender }, mergeParams2());
    const opponentRand = rngFor(seed, defender, 'ranks-test');
    const signal = new AbortController().signal;
    let state = s0;
    let compared = 0;
    for (let i = 0; i < 6000 && !state.result; i++) {
      const owner = engine.currentDecision(state)!.owner;
      const legal = engine.legalActions(state, owner);
      let action: Action;
      if (owner === seat) {
        const picked: Action[] = [ranks[0]!({ view: state, legal, rand: oracleRand, signal })];
        let rest = legal.filter((a) => a !== picked[0]);
        while (picked.length < 3 && rest.length > 0) {
          const next = ranks[picked.length]!({ view: state, legal: rest, rand: altRand, signal });
          picked.push(next);
          rest = rest.filter((a) => a !== next);
        }
        action = await session.choose({ view: state, legal, rand: sessionRand, signal });
        expect(action).toBe(legal.length >= 2 ? picked[picked.length - 1] : picked[0]);
        compared++;
      } else {
        action = opponent({ view: state, legal, rand: opponentRand, signal });
      }
      state = engine.submit(state, action).state;
    }
    expect(compared).toBeGreaterThan(20);
    expect(session.stats().swallowedErrors).toBe(0);
  });
});

describe('greedy2 applies each candidate to the view with common dice (SRC-004, SRC-006)', () => {
  it('[SRC-006] every candidate is applied to the view on its own copy, with the seed of the decision, and evaluated for the seat', async () => {
    const p = await position(defender, 60, 3);
    const before = structuredClone(p.view);
    const submit = vi.spyOn(Engine.prototype, 'submit');
    const seen: { seat: SideId; state: GameState }[] = [];
    const s = await makeGreedy2Bot(
      { k: 3 },
      { evaluate: (view, seat) => (seen.push({ seat, state: view }), 0) },
    ).start(p.init);
    await s.choose(req(p));
    expect(submit).toHaveBeenCalledTimes(3);
    const expected = seedRng(rolloutSeed(p.init.seed, defender, p.view.seq, 0));
    for (const [state] of submit.mock.calls) {
      expect(state).not.toBe(p.view);
      expect(state.rng).toEqual(expected);
      expect({ ...state, rng: null }).toEqual({ ...p.view, rng: null });
    }
    expect(seen.map((x) => x.seat)).toEqual([defender, defender, defender]);
    expect(p.view).toEqual(before);
  });

  it('[SRC-006] completes a whole game as the defender, searching on its own decisions', async () => {
    const { bot, sessions } = recording(makeGreedy2Bot());
    const rec = await play(bot, defender, 'def-seat');
    expect(rec.capped).toBe(false);
    expect(rec.winner === null && rec.reason === null).toBe(false);
    const st = sessions[0]!.stats();
    expect(st.decisions).toBe(rec.sides[defender]!.actions);
    expect(st.searches).toBeGreaterThan(0);
    expect(st.fallbacks).toBe(0);
    expect(st.swallowedErrors).toBe(0);
  });
});

describe('greedy2 outside the search scenarios (SRC-001)', () => {
  it('[SRC-001] in lma-2 every decision equals plain H2 and each is counted as a fallback', async () => {
    const { bot, sessions } = recording(makeGreedy2Bot());
    const seat = scenarioById('lma-2')!.firstSide;
    const plain = await play(heuristic2Bot, seat, 'fb', 'lma-2', 250);
    const greedy = await play(bot, seat, 'fb', 'lma-2', 250);
    expect(greedy.actions.length).toBeGreaterThan(100);
    expect(greedy.actions).toEqual(plain.actions);
    const st = sessions[0]!.stats();
    expect(st.decisions).toBeGreaterThan(20);
    expect(st.decisions).toBe(greedy.sides[seat]!.actions);
    expect(st.fallbacks).toBe(st.decisions);
    expect(st.searches).toBe(0);
    expect(st.wallMs).toBe(0);
  });

  it('[SRC-001] searches nowhere outside SEARCH_SCENARIOS, even with a scripted evaluator that would change the play', async () => {
    const ev = scripted([0, 0, 1]);
    const seat = scenarioById('sk-s35')!.firstSide;
    const rec = await play(makeGreedy2Bot({ k: 3 }, { evaluate: ev.evaluate }), seat, 'fb2', 'sk-s35', 120);
    const plain = await play(heuristic2Bot, seat, 'fb2', 'sk-s35', 120);
    expect(ev.calls()).toBe(0);
    expect(rec.actions).toEqual(plain.actions);
  });
});

describe('greedy2 description and statistics (SRC-007, SRC-008)', () => {
  it('[SRC-007] the parameter hash covers K and the base parameters, and describe lists them', () => {
    const h1 = makeGreedy2Bot({ k: 1 }).describe();
    const h3 = makeGreedy2Bot({ k: 3 }).describe();
    expect(h1.paramsHash).not.toBe(h3.paramsHash);
    expect(h1.params['k']).toBe(1);
    expect(h3.params['k']).toBe(3);
    const tuned = makeGreedy2Bot({ k: 3, base: { wFire: 2 } }).describe();
    expect(tuned.paramsHash).not.toBe(h3.paramsHash);
    expect(tuned.params['base']).toEqual(mergeParams2({ wFire: 2 }));
    expect(h3.params['base']).toEqual(mergeParams2());
    expect(makeGreedy2Bot({ k: 3 }).describe().paramsHash).toBe(h3.paramsHash);
    expect(h3.paramsHash).not.toBe(heuristic2Bot.describe().paramsHash);
  });

  it('[SRC-007] reading the statistics, or the clock the time is taken from, does not change play', async () => {
    const quiet = await play(makeGreedy2Bot(), attacker, 'stat-play');
    const bot = makeGreedy2Bot({}, { now: (() => { let t = 0; return () => (t += Math.exp(t % 7)); })() });
    const reading: BotRuntime = {
      ...bot,
      start: async (init) => {
        const s = await bot.start(init);
        return { ...s, choose: async (r) => { const a = await s.choose(r); s.stats(); return a; } };
      },
    };
    const loud = await play(reading, attacker, 'stat-play');
    expect(loud.actions).toEqual(quiet.actions);
  });

  it('[SRC-007] the statistics of a game: decisions, searches, no rollouts, no presets, wall time from the clock', async () => {
    let t = 0;
    const { bot, sessions } = recording(makeGreedy2Bot({ k: 3 }, { now: () => (t += 10) }));
    const rec = await play(bot, attacker, 'stat-count');
    const st = sessions[0]!.stats();
    expect(st.decisions).toBe(rec.sides[attacker]!.actions);
    expect(st.searches).toBeGreaterThan(0);
    expect(st.searches).toBeLessThan(st.decisions);
    expect(st.rollouts).toBe(0);
    expect(st.presetCounts).toEqual({});
    expect(st.fallbacks).toBe(0);
    expect(st.swallowedErrors).toBe(0);
    expect(st.wallMs).toBe(10 * st.searches); // two clock reads per search, 10 apart
    st.presetCounts['x'] = 1;
    st.decisions = -1;
    expect(sessions[0]!.stats().presetCounts).toEqual({});
    expect(sessions[0]!.stats().decisions).toBe(rec.sides[attacker]!.actions);
  });

  it('[SRC-002] is a pure function of the configuration, the view, the seat and the match seed: no state across games', async () => {
    const bot = makeGreedy2Bot();
    const first = await play(bot, attacker, 'pure');
    const second = await play(bot, attacker, 'pure');
    expect(second.actions).toEqual(first.actions);
    const p = await position(attacker, 60, 3);
    const a = await (await bot.start(p.init)).choose(req(p));
    const b = await (await makeGreedy2Bot().start(p.init)).choose(req(p));
    expect(b).toEqual(a);
  });

  it('[SRC-008] the default configuration is K 3 with the default Heuristic 2 parameters, and a bot built without one uses it', () => {
    expect(DEFAULT_GREEDY2_CONFIG.k).toBe(3);
    expect(DEFAULT_GREEDY2_CONFIG.base).toEqual({});
    const d = makeGreedy2Bot();
    expect(d.id).toBe('greedy2');
    expect(d.describe().params['k']).toBe(3);
    expect(d.describe().paramsHash).toBe(makeGreedy2Bot(DEFAULT_GREEDY2_CONFIG).describe().paramsHash);
    expect(d.describe().paramsHash).toBe(makeGreedy2Bot({}).describe().paramsHash);
  });

  it('[SRC-008] an entry of the configuration that is undefined takes the default', () => {
    expect(makeGreedy2Bot({ k: undefined }).describe().paramsHash).toBe(makeGreedy2Bot().describe().paramsHash);
    expect(makeGreedy2Bot({ k: undefined, base: undefined }).describe().params['k']).toBe(3);
    expect(makeGreedy2Bot({ k: 2, base: undefined }).describe().params['k']).toBe(2);
  });

  it('[SRC-004] rejects a K that is not a whole number of at least 1, naming `k`', () => {
    for (const k of [0, -1, 1.5, NaN, Infinity]) expect(() => makeGreedy2Bot({ k })).toThrow(/\bk\b/);
  });
});

describe('greedy2 swallowed errors (SRC-007)', () => {
  it('[SRC-007] an error while evaluating a candidate is counted and the decision is the first choice of H2', async () => {
    const p = await position(attacker, 60, 3);
    const [a1] = h2Ranking(p, 1);
    const s = await makeGreedy2Bot({ k: 3 }, { evaluate: () => { throw new Error('boom'); } }).start(p.init);
    expect(await s.choose(req(p))).toBe(a1);
    expect(s.stats().swallowedErrors).toBe(1);
    expect(s.stats().searches).toBe(1);
    expect(s.stats().unequalDecisions).toBe(0);
    expect(s.stats().lastError).toBe('boom');
  });

  it('[SRC-007] a value that is not a finite number is an error too, and an error on the second candidate falls back to the first', async () => {
    const p = await position(attacker, 60, 3);
    const [a1] = h2Ranking(p, 1);
    for (const script of [[0.5, NaN, 0.1], [0.5, 0.1, Infinity]]) {
      const s = await makeGreedy2Bot({ k: 3 }, { evaluate: scripted(script).evaluate }).start(p.init);
      expect(await s.choose(req(p))).toBe(a1);
      expect(s.stats().swallowedErrors).toBe(1);
    }
  });

  it('[SRC-007] a failing evaluator does not stop a game: every decision falls back, the counter is the number of searches', async () => {
    const { bot, sessions } = recording(makeGreedy2Bot({ k: 3 }, { evaluate: () => { throw new Error('boom'); } }));
    const rec = await play(bot, attacker, 'boom');
    const plain = await play(heuristic2Bot, attacker, 'boom');
    expect(rec.actions).toEqual(plain.actions);
    const st = sessions[0]!.stats();
    expect(st.swallowedErrors).toBe(st.searches);
    expect(st.swallowedErrors).toBeGreaterThan(0);
  });
});
