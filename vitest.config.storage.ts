import { defineConfig } from 'vitest/config';
import { createTestServiceAuthEnv } from './test/support/service-auth-env.js';
import { resolveTestStorageBuckets } from './test/support/test-env.js';

const buckets = resolveTestStorageBuckets();

// The StoragePort contract suite alone. Point it at another provider by changing STORAGE_*
// and TEST_STORAGE_* env vars only (docs/storage-providers.md). Needs no database or Redis.
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['test/storage.contract.int-spec.ts'],
    globalSetup: ['./test/support/storage-setup.ts'],
    env: {
      NODE_ENV: 'test',
      // Throwaway Ed25519 keys for this run (current + previous), never read from .env.
      ...createTestServiceAuthEnv(),
      STORAGE_ORIGINALS_BUCKET: buckets.originals,
      STORAGE_OUTPUTS_BUCKET: buckets.outputs,
    },
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
