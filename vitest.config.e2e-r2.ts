import { randomBytes } from 'node:crypto';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';
import { createTestServiceAuthEnv } from './test/support/service-auth-env.js';

/**
 * Release check (ADR 027 §4, docs/manual-checks.md): one E2E flow (the smoke suite: a
 * document and a video, played through the edge stub) with the api and the worker on a real
 * Cloudflare R2 bucket, by configuration only (docker-compose.e2e.r2.yml). Opt-in: skipped
 * unless every E2E_R2_* variable below is set. Run by hand or by the release-gate workflow;
 * never in the default suites. Everything it creates is deleted at the end.
 */
const REQUIRED = [
  'E2E_R2_ENDPOINT',
  'E2E_R2_ACCESS_KEY_ID',
  'E2E_R2_SECRET_ACCESS_KEY',
  'E2E_R2_BUCKET',
] as const;

const fileEnv = loadEnv('test', process.cwd(), 'E2E_');
const get = (key: string) => process.env[key] || fileEnv[key] || undefined;
const live = REQUIRED.every((key) => get(key));

const run = live
  ? {
      ...createTestServiceAuthEnv(),
      E2E_STORAGE: 'r2',
      E2E_WEBHOOK_SECRET: randomBytes(32).toString('base64url'),
      E2E_DELIVERY_SECRET: randomBytes(32).toString('base64url'),
      E2E_CLOUDFLARE_TOKEN: randomBytes(24).toString('base64url'),
      ...Object.fromEntries(
        [...REQUIRED, 'E2E_R2_OUTPUTS_BUCKET'].flatMap((key) =>
          get(key) ? [[key, get(key)!]] : [],
        ),
      ),
    }
  : {};
Object.assign(process.env, run);
if (!live) {
  console.warn(
    `R2 E2E check skipped: set ${REQUIRED.join(', ')} (docs/manual-checks.md).`,
  );
}

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: live ? ['test/e2e/smoke.e2e-spec.ts'] : [],
    passWithNoTests: true,
    globalSetup: live ? ['./test/e2e/support/global-setup.ts'] : [],
    env: { NODE_ENV: 'test', ...run },
    fileParallelism: false,
    testTimeout: 15 * 60_000,
    hookTimeout: 10 * 60_000,
    reporters: ['default', 'junit'],
    outputFile: { junit: 'test-results/e2e-r2/junit.xml' },
  },
});
