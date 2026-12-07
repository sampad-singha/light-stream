import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

/**
 * Release check against the real staging edge (test/edge.live-spec.ts, docs/manual-checks.md).
 * Opt-in: skipped unless every variable below is set (environment or .env). The deny-list
 * part also needs E2E_CLOUDFLARE_ACCOUNT_ID, E2E_EDGE_KV_NAMESPACE_ID and E2E_EDGE_KV_API_TOKEN,
 * for the STAGING namespace only: it writes one entry that expires after 2 minutes.
 */
const REQUIRED = [
  'E2E_EDGE_BASE_URL',
  'E2E_EDGE_DELIVERY_KEY_ID',
  'E2E_EDGE_DELIVERY_SECRET',
  'E2E_R2_ENDPOINT',
  'E2E_R2_ACCESS_KEY_ID',
  'E2E_R2_SECRET_ACCESS_KEY',
  'E2E_R2_OUTPUTS_BUCKET',
] as const;
const OPTIONAL = [
  'E2E_CLOUDFLARE_ACCOUNT_ID',
  'E2E_CLOUDFLARE_API_BASE_URL',
  'E2E_EDGE_KV_NAMESPACE_ID',
  'E2E_EDGE_KV_API_TOKEN',
] as const;

const fileEnv = loadEnv('test', process.cwd(), 'E2E_');
const get = (key: string) => process.env[key] || fileEnv[key] || undefined;
const live = REQUIRED.every((key) => get(key));
if (!live) {
  console.warn(
    `Edge live check skipped: set ${REQUIRED.join(', ')} (docs/manual-checks.md).`,
  );
}

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['test/edge.live-spec.ts'],
    env: live
      ? {
          NODE_ENV: 'test',
          EDGE_LIVE: '1',
          ...Object.fromEntries(
            [...REQUIRED, ...OPTIONAL].flatMap((key) =>
              get(key) ? [[key, get(key)!]] : [],
            ),
          ),
        }
      : { EDGE_LIVE: '' },
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
