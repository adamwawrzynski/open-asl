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

/** How a Heuristic 2 bot presents itself in the registry (the default is the current one, `heuristic2` 2.1). */
export interface H2Identity {
  id: string;
  name: string;
  version: string;
}

const CURRENT: H2Identity = { id: 'heuristic2', name: 'Heuristic 2.1 (maneuver-first, defender fix)', version: '2.1' };

/**
 * The Heuristic 2 bot with `over` applied on top of the default parameters. Unless `identity` says otherwise every
 * variant has the id `heuristic2` and the same version; `describe().paramsHash` tells the variants apart. One policy
 * (with its own memory) per session. `hooks` (tests, diagnostics) are shared by every session of the bot.
 */
export function makeHeuristic2Bot(over: Partial<Heuristic2Params> = {}, hooks: H2Hooks = {}, identity: H2Identity = CURRENT): BotRuntime {
  const params = mergeParams2(over);
  const hash = paramsHash({ ...params });
  return {
    id: identity.id,
    name: identity.name,
    version: identity.version,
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

/**
 * Heuristic 2 as it played the defender before the defender fix: the shared fire end threshold (0.3 instead of
 * `pDefFireEndBelow` 0.15) and the attacker's achieved goals dropped (`pDefKeepAchieved` 0). Offered in the bot picker
 * next to `heuristic2` to compare the two.
 */
export const heuristic2LegacyBot: BotRuntime = makeHeuristic2Bot(
  { pDefKeepAchieved: 0, pDefFireEndBelow: 0.3 },
  {},
  { id: 'heuristic2-v20', name: 'Heuristic 2.0 (before the defender fix)', version: '2.0' },
);
