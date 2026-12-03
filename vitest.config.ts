import { defineConfig } from 'vitest/config';
import os from 'node:os';

/**
 * Worker count is capped deliberately.
 *
 * Vitest defaults to one worker per test file, which here means sixteen forks.
 * On a 4 GB laptop that thrashes, and on CI it made teardown unreliable.
 * dev-library targets modest machines, so its own suite should behave on one.
 *
 * These are top-level options: `poolOptions` was removed in Vitest 4, and a
 * config that still nests them is silently ignored.
 */
const cpus = os.availableParallelism?.() ?? os.cpus().length;
const override = Number(process.env['DEVLIB_TEST_WORKERS'] ?? '');
const maxWorkers =
  Number.isFinite(override) && override > 0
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
    teardownTimeout: 20000,
    pool: 'forks',
    maxWorkers,
    minWorkers: 1,
    reporters: ['default'],
  },
});
