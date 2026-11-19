import type { BotRuntime } from '../types';
import { paramsHash } from '../util';
import { mergeParams } from './params';
import type { HeuristicParams } from './params';
import { createHeuristicPolicy } from './policy';

export * from './params';
export * from './objectives';
export * from './moveScore';
export * from './fireScore';
export * from './policy';

/**
 * The heuristic R1 bot with `over` applied on top of the default parameters. Every variant has the id `heuristic`
 * and the same version; `describe().paramsHash` tells the variants apart.
 */
export function makeHeuristicBot(over: Partial<HeuristicParams> = {}): BotRuntime {
  const params = mergeParams(over);
  const hash = paramsHash({ ...params });
  return {
    id: 'heuristic',
    name: 'Heuristic R1',
    version: '1.0',
    describe: () => ({ params: { ...params }, paramsHash: hash }),
    supports: () => true,
    start: async (init) => {
      const policy = createHeuristicPolicy(init, params);
      return {
        choose: async (req) => policy(req),
        dispose: () => {},
      };
    },
  };
}

/** The heuristic bot with the default parameters. */
export const heuristicBot: BotRuntime = makeHeuristicBot();
