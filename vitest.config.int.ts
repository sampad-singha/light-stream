import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';
import {
  TEST_JOB_QUEUE_PREFIX,
  resolveTestDatabaseUrl,
  resolveTestRedisUrl,
  resolveTestStorageBuckets,
} from './test/support/test-env.js';
import { createTestServiceAuthEnv } from './test/support/service-auth-env.js';

const buckets = resolveTestStorageBuckets();

// Integration tests: run against the Docker Compose stack (`npm run infra:up`), on a separate
// `_test` database (migrated once, emptied between tests), separate test buckets and a
// separate Redis database with its own queue prefix. Never the dev database, buckets or queues.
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
      REDIS_URL: resolveTestRedisUrl(),
      JOB_QUEUE_PREFIX: TEST_JOB_QUEUE_PREFIX,
      // Workers only process jobs in tests that start them (consumer.start()), so other suites
      // see their assets stay `queued`.
      JOB_CONSUMERS_ENABLED: 'false',
      // Likewise the webhook dispatcher: only the tests that start one send anything, and
      // only to their own fake Main, never to a WEBHOOK_URL from .env.
      WEBHOOK_DISPATCHER_ENABLED: 'false',
      // Never block assets in a real KV namespace from .env: tests inject their own deny list.
      EDGE_DENY_LIST: 'none',
      // The api's /metrics server binds any free port, so api apps never clash (ADR 026).
      API_HEALTH_PORT: '0',
      // The maintenance scheduler's timers stay off: tests run the jobs directly (runOnce).
      MAINTENANCE_ENABLED: 'false',
      // Its own scratch directory, so tests can check that jobs leave nothing behind.
      WORKER_TEMP_DIR: join(tmpdir(), 'light-stream-test-work'),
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
