import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['apps/**/*.test.ts', 'packages/**/*.test.ts'],
    // Integration tests share one Postgres and Redis, each in its own schema or stream.
    fileParallelism: false,
    testTimeout: 15_000,
  },
});
