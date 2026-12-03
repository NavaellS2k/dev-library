import { defineConfig } from 'vitest/config';
import os from 'node:os';

/**
 * Worker count is capped deliberately.
 *
 * Vitest defaults to one worker per test file, which on a 4 GB laptop means a
 * dozen forks competing for memory and the suite thrashing rather than running.
 * dev-library targets modest machines, so its own tests should behave on one.
 */
const cpus = os.availableParallelism?.() ?? os.cpus().length;
const override = Number(process.env['DEVLIB_TEST_FORKS'] ?? '');
const maxForks = Number.isFinite(override) && override > 0
  ? override
  : Math.max(1, Math.min(4, Math.floor(cpus / 2)));

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Several suites spawn the real CLI or a real MCP server, which is slow
    // on a loaded machine; the budget is about catching hangs, not speed.
    testTimeout: 120000,
    hookTimeout: 120000,
    pool: 'forks',
    poolOptions: {
      forks: { minForks: 1, maxForks },
    },
    reporters: ['default'],
  },
});
