// The bots themselves live in `@asl/bots`; the app re-exports what its screens use, plus the status-line caption.
export { BOT_CHOICES, resolveBot } from '@asl/bots';
export { captionFor } from './caption';
