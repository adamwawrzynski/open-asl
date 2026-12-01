import type { Action } from '@asl/engine';
import type { BotChoose, BotInit, BotRuntime, BotSession } from '@asl/bots';

/**
 * A stand-in for the real search bot (`mcts2`, requirement SRC-009 of `search-bots-r3`), which does not exist yet.
 * It has the same application interface (a factory taking `{sims}`, a `searchesIn` predicate, cooperative yielding,
 * an abort signal) and its work is a busy loop in small steps, so the app's mechanism can be built and measured
 * against it. It is registered in tests only, never in the shipped registry.
 */

export interface StubSearchConfig {
  /** The simulation count; a positive integer, as the real factory requires (SRC-002). */
  sims: number;
  /** Total busy work per decision, in milliseconds (default 0: answers at once). */
  workMs?: number;
  /** One busy step, in milliseconds (default 1). */
  stepMs?: number;
  /** Yield to the event loop whenever this much work has passed; `Infinity` never yields (default 30, as SRC-009). */
  sliceMs?: number;
  /** Scenario ids in which the bot searches (default `['sk-s7']`); in the others it "plays as Heuristic 2". */
  searchScenarios?: string[];
  /**
   * The clock the busy work and the slice measurement use (default: the real one, `performance.now` and a busy-wait).
   * A test that must not depend on how loaded the machine is passes a virtual one, where `burn` just advances `now`.
   */
  clock?: StubClock;
  /** What "yield to the event loop" does (default: a macrotask turn). A test passes a gate to hold the search between slices. */
  yieldTurn?: () => Promise<void>;
}

export interface StubClock {
  now(): number;
  /** Does `ms` of work: a real clock busy-waits, a virtual one advances itself. */
  burn(ms: number): void;
}

/** A clock that does not depend on the machine: `burn` advances `now` by exactly the work asked for. */
export function virtualClock(): StubClock {
  let t = 0;
  return { now: () => t, burn: (ms) => void (t += ms) };
}

const realClock = (): StubClock => ({
  now: () => performance.now(),
  burn: (ms) => {
    const t0 = performance.now();
    while (performance.now() - t0 < ms) {
      // busy
    }
  },
});

/** The runtime plus what a test needs to observe about the work it did. */
export interface StubSearchBot extends BotRuntime {
  readonly config: Readonly<Required<Pick<StubSearchConfig, 'sims' | 'workMs' | 'stepMs' | 'sliceMs' | 'searchScenarios'>>>;
  /** Every uninterrupted stretch of work (ms), across all decisions, in order. */
  readonly slices: number[];
  /** Busy steps done so far, across all decisions. */
  stepsDone: number;
  /** Sessions disposed so far. */
  disposed: number;
}

export const STUB_BOT_ID = 'stub-search';
/** The stub's registered default simulation count (what the real bot's validated primary budget is in phase B). */
export const STUB_DEFAULT_SIMS = 32;
export const STUB_SEARCH_SCENARIOS: readonly string[] = ['sk-s7'];

/** The stub's `searchesIn`: true exactly for `STUB_SEARCH_SCENARIOS`. */
export const stubSearchesIn = (scenario: string): boolean => STUB_SEARCH_SCENARIOS.includes(scenario);

const abortError = () => new DOMException('The search was aborted', 'AbortError');
const nextTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Builds the stub. Like the real factory it throws on an invalid `sims`. A decision does `workMs` of busy work in
 * `stepMs` steps, draws one random number per step, and picks the action from those draws: the action never depends
 * on `sliceMs`, which only decides when the loop yields. Abort is checked at every yield (and on entry); an aborted
 * `choose` rejects with an `AbortError` and does no further work.
 */
export function makeStubSearchBot(config: StubSearchConfig): StubSearchBot {
  if (!Number.isInteger(config.sims) || config.sims < 1) throw new RangeError(`sims must be a positive integer, got ${String(config.sims)}`);
  const full = {
    sims: config.sims,
    workMs: config.workMs ?? 0,
    stepMs: config.stepMs ?? 1,
    sliceMs: config.sliceMs ?? 30,
    searchScenarios: [...(config.searchScenarios ?? STUB_SEARCH_SCENARIOS)],
  };
  const clock = config.clock ?? realClock();
  const { now } = clock;
  const yieldTurn = config.yieldTurn ?? nextTurn;
  const bot: StubSearchBot = {
    id: STUB_BOT_ID,
    name: 'Stub search bot',
    version: '1',
    config: full,
    slices: [],
    stepsDone: 0,
    disposed: 0,
    describe: () => ({ params: { sims: full.sims }, paramsHash: `stub-sims-${full.sims}` }),
    supports: () => true,
    start: async (_init: BotInit): Promise<BotSession> => ({
      choose: async ({ legal, rand, signal }: BotChoose): Promise<Action> => {
        if (signal.aborted) throw abortError();
        const steps = Math.round(full.workMs / full.stepMs);
        let drawn = 0;
        let sliceStart = now();
        for (let i = 0; i < steps; i++) {
          clock.burn(full.stepMs);
          bot.stepsDone++;
          drawn += rand();
          if (i < steps - 1 && now() - sliceStart >= full.sliceMs) {
            bot.slices.push(now() - sliceStart);
            await yieldTurn();
            if (signal.aborted) throw abortError();
            sliceStart = now();
          }
        }
        bot.slices.push(now() - sliceStart);
        const pick = Math.floor(((drawn + rand()) % 1) * legal.length);
        return legal[pick]!;
      },
      dispose: () => {
        bot.disposed++;
      },
    }),
  };
  return bot;
}
