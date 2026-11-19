import { defineConfig } from 'vitest/config';

/** Opt-in eval scripts (long background runs); run with `vitest run --config vitest.eval.config.ts eval/<file>.eval.ts`. */
export default defineConfig({ test: { name: 'bots-eval', include: ['eval/**/*.eval.ts'], testTimeout: 86_400_000 } });
