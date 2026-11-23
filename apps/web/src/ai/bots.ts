// The bots themselves live in `@asl/bots`; the app re-exports what its screens use, plus the status-line caption.
export { BOT_CHOICES, resolveBot } from '@asl/bots';
export { captionFor } from './caption';

/**
 * Short code names of the Heuristic 2 variants (the labels of the experiment reports), shown after the name in the app so a
 * bot can be matched with the reports. Display only: the registered `name` stays as it is (stored matches and the bots'
 * identity tests use it).
 */
export const BOT_CODES: Readonly<Record<string, string>> = {
  'heuristic2-v20': 'v20',
  'heuristic2-t0': 't0',
  'heuristic2-d1': 'd1',
  'heuristic2-d2': 'd2',
  'heuristic2-f1': 'f1',
};

/** The name of a bot as the screens show it: the registered name, then its code name in brackets when it has one. */
export function botLabel(bot: { id: string; name: string }): string {
  const code = Object.hasOwn(BOT_CODES, bot.id) ? BOT_CODES[bot.id] : undefined;
  return code === undefined ? bot.name : `${bot.name} [${code}]`;
}
