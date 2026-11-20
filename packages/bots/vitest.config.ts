import { defineProject } from 'vitest/config';

export default defineProject({
  test: { name: 'bots', include: ['test/**/*.test.ts'], testTimeout: 120_000, hookTimeout: 120_000 },
});
