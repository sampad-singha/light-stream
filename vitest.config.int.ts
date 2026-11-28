import { defineConfig } from 'vitest/config';
import {
  resolveTestDatabaseUrl,
  resolveTestStorageBuckets,
} from './test/support/test-env.js';

const buckets = resolveTestStorageBuckets();

// Integration tests: run against the Docker Compose stack (`npm run infra:up`), on a separate
// `_test` database (migrated once, emptied between tests) and separate test buckets.
// Never the dev database or dev buckets.
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['test/**/*.int-spec.ts'],
    globalSetup: ['./test/support/global-setup.ts'],
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: resolveTestDatabaseUrl(),
      STORAGE_ORIGINALS_BUCKET: buckets.originals,
      STORAGE_OUTPUTS_BUCKET: buckets.outputs,
    },
    // Files share one database, so they must not run at the same time.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
