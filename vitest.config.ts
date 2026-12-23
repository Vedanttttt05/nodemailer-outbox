import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The Prisma tests are separate projects with their own dependencies and runner.
    include: ['test/*.test.ts'],
    globalSetup: ['test/support/build.ts'],
    testTimeout: 20_000,
    // Many tests start real processes. More at once would make their timing unreliable.
    maxConcurrency: 5,
    maxWorkers: '50%',
  },
});
