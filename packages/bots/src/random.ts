import type { BotRuntime } from './types';
import { paramsHash } from './util';

/** Action types the random bot avoids three picks in four (ending the phase or passing the defence). */
const ENDS_THE_TURN = new Set(['endPhase', 'defPass']);

/**
 * Uniformly random among the legal actions, except that it prefers doing something to ending the phase or passing
 * (three picks in four), so it plays on rather than idling through every phase. Same rule as the engine's own
 * random self-play (`@asl/content` `pickMostlyDoing`).
 */
export const randomBot: BotRuntime = {
  id: 'random',
  name: 'Random legal moves',
  version: '1',
  describe: () => ({ params: {}, paramsHash: paramsHash({}) }),
  supports: () => true,
  start: async () => ({
    choose: async ({ legal, rand }) => {
      const doing = legal.filter((a) => !ENDS_THE_TURN.has(a.type));
      const pool = doing.length > 0 && rand() < 0.75 ? doing : legal;
      return pool[Math.floor(rand() * pool.length)]!;
    },
    dispose: () => {},
  }),
};
