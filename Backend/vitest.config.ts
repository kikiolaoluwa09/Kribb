import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['test/global-setup.ts'],
    include: ['test/**/*.test.ts'],
    testTimeout: 20_000,
    hookTimeout: 60_000,
    maxWorkers: 4,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/server.ts', 'src/worker.ts', 'src/platform/process.ts', 'src/platform/db/schema.ts', 'src/**/types.ts'],
      thresholds: {
        lines: 60,
        'src/platform/money/**': { lines: 80 }, 'src/domain/**': { lines: 80 }, 'src/policies/**': { lines: 80 },
        'src/modules/payments/**': { lines: 80 }, 'src/modules/cases/**': { lines: 80 },
      },
    },
  },
});
