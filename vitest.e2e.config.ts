import { defineConfig } from 'vitest/config';

// End-to-end tests drive a running stack (`pnpm up`) over HTTP, so they are not part of `pnpm test`.
export default defineConfig({
  test: {
    include: ['e2e/**/*.e2e.test.ts'],
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 30_000,
  },
});
