import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// The verifier's keys come from the shared test vectors, so the Worker checks the same tokens
// as Streaming (docs/delivery-token-vectors.json). Test secrets only.
const vectors = JSON.parse(
  readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      'docs',
      'delivery-token-vectors.json',
    ),
    'utf8',
  ),
) as { keys: { verifier: Record<string, string> } };

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: {
          DELIVERY_KEYS: JSON.stringify(vectors.keys.verifier),
          ALLOWED_ORIGINS:
            'https://lms.example.test,https://admin.example.test',
          BROWSER_MAX_AGE_SECONDS: '600',
          // Tests read KV on every request; the per-instance memory has its own test.
          DENY_LIST_CACHE_SECONDS: '0',
          CACHE_MAX_OBJECT_BYTES: '1048576',
        },
      },
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
  },
});
