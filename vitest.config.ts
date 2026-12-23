import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The Prisma tests are separate projects with their own dependencies and runner.
  test: { include: ['test/*.test.ts'], testTimeout: 20_000 },
});
