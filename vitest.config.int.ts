import { defineConfig } from 'vitest/config';
import {
  resolveTestDatabaseUrl,
  resolveTestStorageBuckets,
} from './test/support/test-env.js';
import { createTestServiceAuthEnv } from './test/support/service-auth-env.js';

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
      // Throwaway Ed25519 keys for this run (current + previous), never read from .env.
      ...createTestServiceAuthEnv(),
      DATABASE_URL: resolveTestDatabaseUrl(),
      STORAGE_ORIGINALS_BUCKET: buckets.originals,
      STORAGE_OUTPUTS_BUCKET: buckets.outputs,
      // The smallest multipart layout S3 allows, so multipart tests upload ~11 MiB, not 130.
      UPLOAD_MULTIPART_THRESHOLD: '5MiB',
      UPLOAD_PART_SIZE: '5MiB',
    },
    // Files share one database, so they must not run at the same time.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
