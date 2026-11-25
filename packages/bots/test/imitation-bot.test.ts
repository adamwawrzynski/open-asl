import { describe, expect, it } from 'vitest';
import { scenarioById } from '@asl/content';
import type { Action, SideId } from '@asl/engine';
import { heuristic2Bot, makeHeuristic2Bot, rngFor } from '../src';
import type { BotChoose, BotRuntime } from '../src';
import { contextFeatures, loadImitationModel, makeImitationBot, scoreCandidates } from '../src/imitation';
import type { ImitationBot, ImitationRuntime } from '../src/imitation';
import type { SearchSession } from '../src/search/stats';
import { SEARCH_SCENARIOS } from '../src/search/scenarios';
import { attackerOf, playMatch } from './harness';
import { imitationModelJson } from './imitationModelFixture';
import { positions } from './imitationPositions';
import type { Position } from './imitationPositions';

const seeded = loadImitationModel(imitationModelJson({ seed: 7 }));
const other = loadImitationModel(imitationModelJson({ seed: 8 }));
/** All weights, biases and the embedding 0: every candidate's logit is exactly 0, so every decision is a tie. */
const zeroModel = loadImitationModel(imitationModelJson({ zero: true }));

const sameRand = (seed: string, side: SideId): (() => number) => rngFor(seed, side, 'imit-test');

/** A bot that keeps the sessions it starts (their statistics) and every (legal list, answer) pair it gave. */
function recording(bot: BotRuntime): { bot: BotRuntime; sessions: SearchSession[]; answers: { legal: Action[]; action: Action }[] } {
  const sessions: SearchSession[] = [];
  const answers: { legal: Action[]; action: Action }[] = [];
  const wrapped: BotRuntime = {
    ...bot,
    start: async (init) => {
      const s = await bot.start(init);
      sessions.push(s as SearchSession);
      return {
        choose: async (req: BotChoose) => {
          const action = await s.choose(req);
          answers.push({ legal: req.legal, action });
          return action;
        },
        dispose: () => s.dispose(),
      };
    },
  };
  return { bot: wrapped, sessions, answers };
}

/** A game of `scenarioId` with `bot` on `seat` against plain Heuristic 2. */
async function play(bot: BotRuntime, scenarioId: string, seed: string, stepCap: number, seat?: SideId) {
  const sc = scenarioById(scenarioId)!;
  const mine = seat ?? sc.sides[0]!.side;
  const bots: Record<SideId, BotRuntime> = {};
  for (const s of sc.sides) bots[s.side] = s.side === mine ? bot : heuristic2Bot;
  return playMatch({ scenario: sc, seed, bots, rngFactory: sameRand, stepCap });
}

const NOT_SEARCH = ['lma-5', 'sk-s32'].find((id) => !SEARCH_SCENARIOS.includes(id))!;

const ctrl = new AbortController();
function requestOf(p: Position, rand: () => number = rngFor('imit-req', p.side, 'imit-test'), legal: Action[] = p.legal): BotChoose {
  return { view: p.view, legal, rand, signal: ctrl.signal };
}
async function sessionAt(bot: ImitationBot, p: Position, seed = 'imit-req'): Promise<SearchSession> {
  return bot.start({ scenario: scenarioById('sk-s7')!, side: p.side, engine: p.engine, seed });
}

describe('[IMP-004] the imit bot: identity and description', () => {
  it('[IMP-004] has the id imit, the name and the version of the R3 bots', () => {
    const bot = makeImitationBot({ model: seeded });
    expect(bot.id).toBe('imit');
    expect(bot.name).toBe('Imitation (behaviour cloning)');
    expect(bot.version).toBe('0.1-wip');
    expect(bot.supports(scenarioById('sk-s7')!, 'ger')).toBe(true);
  });

  it('[IMP-004] describe() lists the model hash, the temperature and base (defaults: temperature 0, base the Heuristic 2 defaults)', () => {
    const d = makeImitationBot({ model: seeded }).describe();
    const params = d.params as { model: { hash: string }; temperature: number; base: Record<string, unknown> };
    expect(params.model.hash).toBe(seeded.hash);
    expect(params.temperature).toBe(0);
    expect(params.base['pAllInTurns']).toBe(1.5);
    const tuned = makeImitationBot({ model: seeded, temperature: 0.5, base: { pAllInTurns: 3 } }).describe().params as typeof params;
    expect(tuned.temperature).toBe(0.5);
    expect(tuned.base['pAllInTurns']).toBe(3);
  });

  it('[IMP-004] the parameter hash differs for two models, two temperatures and two bases, and is the same for the same configuration', () => {
    const h = (c: Parameters<typeof makeImitationBot>[0]): string => makeImitationBot(c).describe().paramsHash;
    expect(h({ model: seeded })).toBe(h({ model: loadImitationModel(imitationModelJson({ seed: 7 })) }));
    expect(h({ model: seeded })).toBe(h({ model: seeded, temperature: 0 }));
    expect(h({ model: seeded })).not.toBe(h({ model: other }));
    expect(h({ model: seeded })).not.toBe(h({ model: seeded, temperature: 0.5 }));
    expect(h({ model: seeded })).not.toBe(h({ model: seeded, base: { pAllInTurns: 3 } }));
  });

  it('[IMP-004] describe() returns a copy: changing it changes neither the bot nor its hash', () => {
    const bot = makeImitationBot({ model: seeded });
    const before = bot.describe().paramsHash;
    (bot.describe().params as { temperature: number }).temperature = 9;
    expect(bot.describe().paramsHash).toBe(before);
    expect((bot.describe().params as { temperature: number }).temperature).toBe(0);
  });

  it('[IMP-004] only a model returned by loadImitationModel is accepted (a raw JSON document, a wrong feature schema, is refused when the bot is built)', () => {
    const raw = imitationModelJson({ seed: 7 });
    // @ts-expect-error a document is not an ImitationModel
    expect(() => makeImitationBot({ model: raw })).toThrow(/loadImitationModel/);
    // @ts-expect-error no model at all
    expect(() => makeImitationBot({})).toThrow(/loadImitationModel/);
    expect(() => loadImitationModel(imitationModelJson({ seed: 7 }, { featureSchema: 2 }))).toThrow(/featureSchema/);
    // a thawed copy of a loaded model is no loaded model either
    expect(() => makeImitationBot({ model: { ...seeded } })).toThrow(/loadImitationModel/);
  });

  it('[IMP-004] a bad temperature or a bad base is refused when the bot is built, naming the problem', () => {
    for (const temperature of [-1, NaN, Infinity]) expect(() => makeImitationBot({ model: seeded, temperature })).toThrow(/temperature/);
    // @ts-expect-error a string is not a temperature
    expect(() => makeImitationBot({ model: seeded, temperature: '1' })).toThrow(/temperature/);
    expect(() => makeImitationBot({ model: seeded, base: { noSuchParameter: 1 } as never })).toThrow(/noSuchParameter/);
    expect(() => makeImitationBot({ model: seeded, base: { pAllInTurns: 'x' } as never })).toThrow(/pAllInTurns/);
  });
});

describe('[IMP-004] the imit bot: a legal answer in a search scenario', () => {
  it('[IMP-004] returns an element of the offered legal list over 200 decisions of seeded games of a search scenario', async () => {
    let scored = 0;
    const score: ImitationRuntime['score'] = (ctx, cands, model) => {
      scored++;
      return scoreCandidates(ctx, cands, model);
    };
    const { bot, answers, sessions } = recording(makeImitationBot({ model: seeded }, { score }));
    for (const seed of ['imit-a', 'imit-b', 'imit-c']) {
      const rec = await play(bot, 'sk-s7', seed, 400);
      expect(rec.steps).toBeGreaterThan(0);
      if (answers.length >= 200) break;
    }
    expect(answers.length).toBeGreaterThanOrEqual(200);
    for (const { legal, action } of answers) expect(legal.includes(action)).toBe(true);
    // some decisions were really scored, and the bot never searched or fell back
    expect(scored).toBeGreaterThan(0);
    const stats = sessions.map((s) => s.stats());
    expect(stats.reduce((n, s) => n + s.decisions, 0)).toBe(answers.length);
    for (const s of stats) {
      expect(s.searches).toBe(0);
      expect(s.fallbacks).toBe(0);
      expect(s.swallowedErrors).toBe(0);
      expect(s.lastError).toBeNull();
    }
  }, 240_000);

  it('[IMP-004] a decision with exactly one legal action is answered at once: nothing is featurised or scored', async () => {
    const [p] = await positions('sk-s7', 1);
    let scored = 0;
    const bot = makeImitationBot({ model: seeded }, { score: (...args) => (scored++, scoreCandidates(...args)) });
    const s = await sessionAt(bot, p!);
    const only = p!.legal[2]!;
    let draws = 0;
    const action = await s.choose(requestOf(p!, () => (draws++, 0.5), [only]));
    expect(action).toBe(only);
    expect(scored).toBe(0);
    expect(draws).toBe(0);
    // an unusable view proves that no feature was computed: it would throw there, and it is not counted as an error
    const junk = { ...requestOf(p!, undefined, [only]), view: {} as never };
    expect(await s.choose(junk)).toBe(only);
    expect(scored).toBe(0);
    const st = s.stats();
    expect(st).toMatchObject({ decisions: 2, searches: 0, fallbacks: 0, swallowedErrors: 0, lastError: null });
    // with two legal actions the model is called, once
    await s.choose(requestOf(p!));
    expect(scored).toBe(1);
  });

  it('[IMP-004] the statistics have the fields of the search bots: searches 0, no rollouts, no presets, wall milliseconds from the clock while featurising and scoring', async () => {
    const [p] = await positions('sk-s7', 1);
    let t = 0;
    const bot = makeImitationBot({ model: seeded }, { now: () => (t += 5) });
    const s = await sessionAt(bot, p!);
    await s.choose(requestOf(p!));
    await s.choose(requestOf(p!, undefined, [p!.legal[0]!]));
    expect(s.stats()).toEqual({
      decisions: 2,
      searches: 0,
      rollouts: 0,
      truncatedRollouts: 0,
      wallMs: 5, // one measured span (two clock readings, 5 apart); the forced decision reads no clock
      presetCounts: {},
      fallbacks: 0,
      swallowedErrors: 0,
      unequalDecisions: 0,
      lastError: null,
    });
    // stats() hands out a copy
    s.stats().presetCounts['x'] = 1;
    expect(s.stats().presetCounts).toEqual({});
  });
});

describe('[IMP-004] the imit bot: greedy play', () => {
  it('[IMP-004] with tied scores the first legal action is returned, and repeating the game repeats the actions', async () => {
    const [p] = await positions('sk-s7', 1);
    const s = await sessionAt(makeImitationBot({ model: zeroModel }), p!);
    expect(await s.choose(requestOf(p!))).toBe(p!.legal[0]);

    const run = async (): Promise<Action[]> => (await play(makeImitationBot({ model: zeroModel }), 'sk-s7', 'imit-tie', 120)).actions;
    const first = await run();
    expect(first.length).toBeGreaterThan(10);
    expect(await run()).toEqual(first);
  }, 120_000);

  it('[IMP-004] picks the highest logit; ties among the highest go to the lowest index', async () => {
    const [p] = await positions('sk-s7', 1);
    const n = p!.legal.length;
    const pick = async (logits: number[]): Promise<number> => {
      const bot = makeImitationBot({ model: seeded }, { score: () => logits });
      const s = await sessionAt(bot, p!);
      return p!.legal.indexOf(await s.choose(requestOf(p!)));
    };
    const flat = new Array<number>(n).fill(0);
    expect(await pick(flat.map((_, i) => (i === n - 1 ? 1 : 0)))).toBe(n - 1);
    expect(await pick(flat.map((_, i) => (i === 1 ? 3 : i === n - 1 ? 3 : 0)))).toBe(1);
    expect(await pick(flat.map((_, i) => -i))).toBe(0);
    expect(await pick(flat.map((_, i) => (i === 1 ? -1 : -2)))).toBe(1);
  });

  it('[IMP-004] greedy play consumes no random draw and does not depend on req.rand', async () => {
    const ps = await positions('sk-s7', 12);
    const bot = makeImitationBot({ model: seeded });
    let draws = 0;
    for (const p of ps) {
      const s = await sessionAt(bot, p);
      const a = await s.choose(requestOf(p, () => (draws++, 0.1)));
      const b = await (await sessionAt(bot, p)).choose(requestOf(p, () => 0.9));
      expect(a).toBe(b);
    }
    expect(draws).toBe(0);
  }, 120_000);

  it('[IMP-004] the answer is the argmax of scoreCandidates over the features of unit A', async () => {
    const ps = await positions('sk-s7', 6);
    const { candidateFeatures, contextFeatures } = await import('../src/imitation');
    for (const p of ps) {
      const logits = scoreCandidates(
        contextFeatures(p.view, p.side, p.engine),
        p.legal.map((a) => candidateFeatures(p.view, a, p.side, p.engine)),
        seeded,
      );
      const best = logits.indexOf(Math.max(...logits));
      const s = await sessionAt(makeImitationBot({ model: seeded }), p);
      expect(await s.choose(requestOf(p))).toBe(p.legal[best]);
    }
  }, 120_000);
});

describe('[IMP-004] the imit bot: sampling at temperature above 0', () => {
  it('[IMP-004] the rule: one uniform draw per sampled decision, the first index whose cumulative softmax(logit / temperature) probability exceeds it', async () => {
    const [p] = await positions('sk-s7', 1);
    const two = [p!.legal[0]!, p!.legal[1]!];
    const choose = async (logits: number[], temperature: number, u: number): Promise<{ index: number; draws: number }> => {
      const bot = makeImitationBot({ model: seeded, temperature }, { score: () => logits });
      const s = await sessionAt(bot, p!);
      let draws = 0;
      const action = await s.choose(requestOf(p!, () => (draws++, u), two));
      return { index: two.indexOf(action), draws };
    };
    // equal logits: probabilities 0.5 / 0.5; u < 0.5 gives index 0, u >= 0.5 gives index 1
    expect(await choose([0, 0], 1, 0)).toEqual({ index: 0, draws: 1 });
    expect(await choose([0, 0], 1, 0.4999)).toEqual({ index: 0, draws: 1 });
    expect(await choose([0, 0], 1, 0.5)).toEqual({ index: 1, draws: 1 });
    expect(await choose([0, 0], 1, 0.9999)).toEqual({ index: 1, draws: 1 });
    // logits [0, ln 3] at temperature 1: probabilities 0.25 / 0.75
    expect((await choose([0, Math.log(3)], 1, 0.2499)).index).toBe(0);
    expect((await choose([0, Math.log(3)], 1, 0.2501)).index).toBe(1);
    // the same logits at temperature 2: softmax([0, ln3 / 2]) = [1, sqrt 3] / (1 + sqrt 3), so P(0) = 0.366
    expect((await choose([0, Math.log(3)], 2, 0.36)).index).toBe(0);
    expect((await choose([0, Math.log(3)], 2, 0.37)).index).toBe(1);
    // a huge logit gap does not overflow and does not give NaN (the maximum is subtracted first)
    expect((await choose([1e6, 0], 1, 0.999999)).index).toBe(0);
    expect((await choose([-1e6, 1e6], 1e-3, 0)).index).toBe(1);
  });

  it('[IMP-004] a forced decision draws nothing even at temperature above 0', async () => {
    const [p] = await positions('sk-s7', 1);
    const s = await sessionAt(makeImitationBot({ model: seeded, temperature: 1 }), p!);
    let draws = 0;
    await s.choose(requestOf(p!, () => (draws++, 0.3), [p!.legal[0]!]));
    expect(draws).toBe(0);
  });

  it('[IMP-004] it uses req.rand: reproducible for the same seed, different from greedy for a model with spread logits', async () => {
    const ps = await positions('sk-s7', 16);
    const greedy = makeImitationBot({ model: seeded });
    const hot = makeImitationBot({ model: seeded, temperature: 3 });
    const answers = async (bot: ImitationBot, seed: string): Promise<Action[]> => {
      const out: Action[] = [];
      for (const p of ps) out.push(await (await sessionAt(bot, p)).choose(requestOf(p, rngFor(seed, p.side, 'imit-test'))));
      return out;
    };
    const a = await answers(hot, 's1');
    expect(await answers(hot, 's1')).toEqual(a);
    expect(await answers(hot, 's2')).not.toEqual(a);
    const g = await answers(greedy, 's1');
    const differing = a.filter((x, i) => x !== g[i]).length;
    expect(differing).toBeGreaterThan(0);
    for (let i = 0; i < ps.length; i++) expect(ps[i]!.legal.includes(a[i]!)).toBe(true);
  }, 120_000);

  it('[IMP-004] a sampled game is reproducible from the match seed', async () => {
    const run = async (): Promise<Action[]> => (await play(makeImitationBot({ model: seeded, temperature: 1 }), 'sk-s7', 'imit-hot', 100)).actions;
    const first = await run();
    expect(await run()).toEqual(first);
  }, 120_000);
});

describe('[IMP-004] the imit bot: fall-back to Heuristic 2', () => {
  it('[IMP-004] outside the 14 search scenarios it plays exactly as Heuristic 2 with the same base and counts every decision as a fall-back', async () => {
    expect(SEARCH_SCENARIOS).not.toContain(NOT_SEARCH);
    const base = { pAllInTurns: 99, wLossRatio: 0 };
    let scored = 0;
    const { bot, sessions, answers } = recording(makeImitationBot({ model: seeded, base }, { score: (...a) => (scored++, scoreCandidates(...a)) }));
    const sc = scenarioById(NOT_SEARCH)!;
    const seat = sc.sides[0]!.side;
    const viaImit = await play(bot, NOT_SEARCH, 'imit-fb', 150, seat);
    const viaH2 = await play(makeHeuristic2Bot(base), NOT_SEARCH, 'imit-fb', 150, seat);
    expect(viaImit.actions.length).toBeGreaterThan(20);
    expect(viaImit.actions).toEqual(viaH2.actions);
    expect(scored).toBe(0);
    const st = sessions[0]!.stats();
    expect(st.decisions).toBe(answers.length);
    expect(st.decisions).toBeGreaterThan(5);
    expect(st.fallbacks).toBe(st.decisions);
    expect(st).toMatchObject({ searches: 0, swallowedErrors: 0, lastError: null, rollouts: 0 });
  }, 120_000);

  it('[IMP-004] the fall-back honours base: the game differs from plain default Heuristic 2 when base changes the play', async () => {
    const base = { pAllInTurns: 99, pStopThreat: 1e9, wPathExposure: 0, wVetoRisk: 0, wLossRatio: 0, pManeuverSurplus: 99 };
    const seat = attackerOf(scenarioById(NOT_SEARCH)!);
    const withBase = await play(makeImitationBot({ model: seeded, base }), NOT_SEARCH, 'imit-fb2', 500, seat);
    const defaults = await play(makeImitationBot({ model: seeded }), NOT_SEARCH, 'imit-fb2', 500, seat);
    const plain = await play(heuristic2Bot, NOT_SEARCH, 'imit-fb2', 500, seat);
    expect(defaults.actions).toEqual(plain.actions);
    expect(withBase.actions).not.toEqual(plain.actions);
  }, 120_000);
});

describe('[IMP-004] the imit bot: a failure becomes Heuristic 2 with counters', () => {
  const FAIL_BASE = { pAllInTurns: 4 };

  /** What Heuristic 2 (with FAIL_BASE) plays for `p`, from a fresh session with the same randomness as `requestOf(p)`. */
  async function h2Plays(p: Position): Promise<Action> {
    const h2 = await makeHeuristic2Bot(FAIL_BASE).start({ scenario: scenarioById('sk-s7')!, side: p.side, engine: p.engine, seed: 'imit-req' });
    return h2.choose(requestOf(p));
  }

  /**
   * Positions of sk-s7 at which Heuristic 2's pick is not at a fixed place of the legal list: its index is neither 0, nor the last, nor
   * floor(length / 2), so a fall-back that played any of those fixed entries (or the first decision of a game, where H2 plays legal[0])
   * would be told from Heuristic 2. At least `NEEDED` positions with distinct list lengths are required; the scan window is widened
   * (never the guard weakened) until they are found. One scanned game is shared by all tests of this block.
   */
  const NEEDED = 3;
  let cached: Promise<{ p: Position; expected: Action }[]> | undefined;
  function qualifying(): Promise<{ p: Position; expected: Action }[]> {
    cached ??= (async () => {
      for (const window of [60, 120, 240]) {
        const found: { p: Position; expected: Action }[] = [];
        for (const p of await positions('sk-s7', window)) {
          const expected = await h2Plays(p);
          const at = p.legal.indexOf(expected);
          const n = p.legal.length;
          if (at <= 0 || at === n - 1 || at === Math.floor(n / 2)) continue;
          if (found.some((f) => f.p.legal.length === n)) continue; // distinct list lengths, so distinct kinds of decision
          found.push({ p, expected });
          if (found.length === NEEDED + 1) break;
        }
        if (found.length >= NEEDED) return found;
      }
      throw new Error(`fewer than ${NEEDED} positions of sk-s7 where Heuristic 2 plays neither the first, the last nor the middle legal action`);
    })();
    return cached;
  }

  /** Runs one failing decision at each qualifying position; the premise is asserted per position. */
  async function failing(runtime: () => ImitationRuntime, mutate?: (req: BotChoose) => BotChoose) {
    const all = await qualifying();
    expect(all.length).toBeGreaterThanOrEqual(NEEDED);
    const out: { action: Action; expected: Action; s: SearchSession; p: Position }[] = [];
    for (const { p, expected } of all) {
      const at = p.legal.indexOf(expected);
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(p.legal.length - 1);
      expect(at).not.toBe(Math.floor(p.legal.length / 2));
      const bot = makeImitationBot({ model: seeded, base: FAIL_BASE }, runtime());
      const s = await sessionAt(bot, p);
      const action = await s.choose(mutate ? mutate(requestOf(p)) : requestOf(p));
      out.push({ action, expected, s, p });
    }
    return out;
  }

  it('[IMP-004] a scorer that throws: swallowedErrors 1, the message in lastError, the answer is the Heuristic 2 action', async () => {
    const results = await failing(() => ({
      score: () => {
        throw new Error('boom');
      },
    }));
    for (const { action, expected, s, p } of results) {
      expect(action).toEqual(expected);
      expect(p.legal.includes(action)).toBe(true);
      expect(s.stats()).toMatchObject({ decisions: 1, swallowedErrors: 1, lastError: 'boom', fallbacks: 0, searches: 0 });
    }
  }, 120_000);

  it('[IMP-004] a non-finite logit (NaN, Infinity, -Infinity): the same, with a message that names it', async () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      for (const { action, expected, s } of await failing(() => ({ score: (_c, cands) => cands.map((_, i) => (i === 1 ? bad : 0)) }))) {
        expect(action).toEqual(expected);
        const st = s.stats();
        expect(st.swallowedErrors).toBe(1);
        expect(st.lastError).toMatch(/non-finite/);
        expect(st.lastError).toContain(String(bad));
      }
    }
  }, 120_000);

  it('[IMP-004] a scorer that returns the wrong number of logits is an error too', async () => {
    for (const { action, expected, s } of await failing(() => ({ score: () => [1] }))) {
      expect(action).toEqual(expected);
      expect(s.stats().swallowedErrors).toBe(1);
      expect(s.stats().lastError).toMatch(/logits/);
    }
  }, 120_000);

  it('[IMP-004] a failure inside featurising only (a view whose decision list is null: the featuriser throws, Heuristic 2 does not) is counted and answered by Heuristic 2', async () => {
    const broken = (req: BotChoose): BotChoose => ({ ...req, view: { ...req.view, decisions: null } as never });
    // the premise: the featuriser really throws on that view, and Heuristic 2 plays it without a problem
    for (const { p } of await qualifying()) expect(() => contextFeatures(broken(requestOf(p)).view, p.side, p.engine)).toThrow();
    for (const { action, expected, s, p } of await failing(() => ({}), broken)) {
      expect(action).toEqual(expected);
      expect(p.legal.includes(action)).toBe(true);
      const st = s.stats();
      expect(st).toMatchObject({ decisions: 1, swallowedErrors: 1, fallbacks: 0, searches: 0 });
      expect(st.lastError).not.toBeNull();
    }
  }, 120_000);

  it('[IMP-004] after a failure the next decision is scored normally again; wall time of a failed attempt is counted', async () => {
    const [p] = await positions('sk-s7', 1);
    let calls = 0;
    let t = 0;
    const bot = makeImitationBot(
      { model: seeded },
      {
        now: () => (t += 3),
        score: (ctx, cands, model) => {
          if (calls++ === 0) throw new Error('first');
          return scoreCandidates(ctx, cands, model);
        },
      },
    );
    const s = await sessionAt(bot, p!);
    await s.choose(requestOf(p!));
    const clean = await s.choose(requestOf(p!));
    const st = s.stats();
    expect(st).toMatchObject({ decisions: 2, swallowedErrors: 1, lastError: 'first', wallMs: 6 });
    const fresh = await (await sessionAt(makeImitationBot({ model: seeded }), p!)).choose(requestOf(p!));
    expect(clean).toBe(fresh);
  });
});
