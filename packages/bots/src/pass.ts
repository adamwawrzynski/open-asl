import type { BotRuntime } from './types';
import { isEndAction, paramsHash } from './util';

/** Ends every step it can (first legal end action), otherwise takes the first legal action. */
export const passBot: BotRuntime = {
  id: 'pass',
  name: 'Passive (ends every phase)',
  version: '1',
  describe: () => ({ params: {}, paramsHash: paramsHash({}) }),
  supports: () => true,
  start: async () => ({
    choose: async ({ legal }) => {
      const pick = legal.find(isEndAction) ?? legal[0];
      if (!pick) throw new Error('passBot: no legal actions');
      return pick;
    },
    dispose: () => {},
  }),
};
