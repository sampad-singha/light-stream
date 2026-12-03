import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';
import { createTestServiceAuthEnv } from './test/support/service-auth-env.js';
import {
  TEST_JOB_QUEUE_PREFIX,
  resolveTestDatabaseUrl,
  resolveTestRedisUrl,
} from './test/support/test-env.js';

/**
 * Opt-in end-to-end test of the object-event backup trigger against real Cloudflare R2 and a
 * real Cloudflare Queue (docs/object-events.md). It runs only when every E2E_* variable
 * below is set (environment or .env); otherwise the suite is skipped. Uses the `_test`
 * database and the test Redis database, never the dev ones.
 */
const REQUIRED = [
  'E2E_R2_ENDPOINT',
  'E2E_R2_ACCESS_KEY_ID',
  'E2E_R2_SECRET_ACCESS_KEY',
  'E2E_R2_BUCKET',
  'E2E_CLOUDFLARE_ACCOUNT_ID',
  'E2E_CLOUDFLARE_QUEUE_ID',
  'E2E_CLOUDFLARE_API_TOKEN',
] as const;

const fileEnv = loadEnv('test', process.cwd(), '');
const get = (key: string) => process.env[key] || fileEnv[key] || undefined;
const live = REQUIRED.every((key) => get(key));

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['test/r2-events.live-spec.ts'],
    globalSetup: live ? ['./test/support/database-setup.ts'] : [],
    env: live
      ? {
          NODE_ENV: 'test',
          R2_EVENTS_LIVE: '1',
          ...createTestServiceAuthEnv(),
          DATABASE_URL: resolveTestDatabaseUrl(),
          REDIS_URL: resolveTestRedisUrl(),
          JOB_QUEUE_PREFIX: TEST_JOB_QUEUE_PREFIX,
          STORAGE_ENDPOINT: get('E2E_R2_ENDPOINT')!,
          STORAGE_PRESIGN_ENDPOINT: get('E2E_R2_ENDPOINT')!,
          STORAGE_REGION: 'auto',
          STORAGE_FORCE_PATH_STYLE: 'false',
          STORAGE_ACCESS_KEY_ID: get('E2E_R2_ACCESS_KEY_ID')!,
          STORAGE_SECRET_ACCESS_KEY: get('E2E_R2_SECRET_ACCESS_KEY')!,
          STORAGE_ORIGINALS_BUCKET: get('E2E_R2_BUCKET')!,
          STORAGE_OUTPUTS_BUCKET: get('E2E_R2_BUCKET')!,
          OBJECT_EVENTS_SOURCE: 'cloudflare-queue',
          // The test drives the consumer itself, one poll at a time.
          OBJECT_EVENTS_CONSUMER_ENABLED: 'false',
          CLOUDFLARE_ACCOUNT_ID: get('E2E_CLOUDFLARE_ACCOUNT_ID')!,
          CLOUDFLARE_QUEUE_ID: get('E2E_CLOUDFLARE_QUEUE_ID')!,
          CLOUDFLARE_API_TOKEN: get('E2E_CLOUDFLARE_API_TOKEN')!,
        }
      : { R2_EVENTS_LIVE: '' },
    testTimeout: 180_000,
    hookTimeout: 120_000,
  },
});
