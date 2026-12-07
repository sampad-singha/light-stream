import { randomBytes } from 'node:crypto';
import { defineConfig } from 'vitest/config';
import { createTestServiceAuthEnv } from './test/support/service-auth-env.js';

/**
 * The E2E suite (ADR 027, docs/e2e.md) against the Compose stack in docker-compose.e2e.yml:
 * the api and the worker from their built images, with their own database, Redis and buckets.
 *
 *   npm run test:e2e:smoke     one document + one ~10 s video (every PR)
 *   npm run test:e2e           every flow and every failure scenario (nightly, before a release)
 *
 * Keys and secrets are generated for this run only and reach the containers through the
 * environment of `docker compose` (the global setup); none is ever written to a file.
 */
const run = {
  ...createTestServiceAuthEnv(),
  E2E_WEBHOOK_SECRET: randomBytes(32).toString('base64url'),
  E2E_DELIVERY_SECRET: randomBytes(32).toString('base64url'),
  E2E_CLOUDFLARE_TOKEN: randomBytes(24).toString('base64url'),
};
Object.assign(process.env, run);

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['test/e2e/**/*.e2e-spec.ts'],
    globalSetup: ['./test/e2e/support/global-setup.ts'],
    env: { NODE_ENV: 'test', ...run },
    // One stack: files take turns (the fakes listen on fixed ports).
    fileParallelism: false,
    testTimeout: 10 * 60_000,
    hookTimeout: 5 * 60_000,
    reporters: ['default', 'junit'],
    outputFile: { junit: 'test-results/e2e/junit.xml' },
  },
});
