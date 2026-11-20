import type { BotRuntime } from '../types';
import { paramsHash } from '../util';
import { mergeParams2 } from './params';
import type { H2Hooks } from './context';
import type { Heuristic2Params } from './params';
import { createHeuristic2Policy } from './policy';

export * from './params';
export * from './context';
export * from './policy';
export * from './excluded';

/**
 * The Heuristic 2 bot with `over` applied on top of the default parameters. Every variant has the id `heuristic2` and
 * the same version; `describe().paramsHash` tells the variants apart. One policy (with its own memory) per session.
 * `hooks` (tests, diagnostics) are shared by every session of the bot.
 */
export function makeHeuristic2Bot(over: Partial<Heuristic2Params> = {}, hooks: H2Hooks = {}): BotRuntime {
  const params = mergeParams2(over);
  const hash = paramsHash({ ...params });
  return {
    id: 'heuristic2',
    name: 'Heuristic 2 (maneuver-first)',
    version: '2.0',
    describe: () => ({ params: { ...params }, paramsHash: hash }),
    supports: () => true,
    start: async (init) => {
      const policy = createHeuristic2Policy(init, params, hooks);
      return {
        choose: async (req) => policy(req),
        dispose: () => {},
      };
    },
  };
}

/** The Heuristic 2 bot with the default parameters. */
export const heuristic2Bot: BotRuntime = makeHeuristic2Bot();
