/**
 * Runs the Node edge stub against the dev outputs bucket, for local playback:
 *   npm run edge:stub        (then set DELIVERY_BASE_URL=http://localhost:8787 for the api)
 * Reads .env: the delivery signing key (DELIVERY_SIGNING_KEY_ID / _SECRET, as the Worker's
 * DELIVERY_KEYS) and STORAGE_*. Never deployed: production runs the Cloudflare Worker.
 */
import 'dotenv/config';
import { startEdgeStub } from './edge-stub.js';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set (see .env.example)`);
  return value;
}

const stub = await startEdgeStub({
  host: process.env.EDGE_STUB_HOST ?? '127.0.0.1',
  port: Number(process.env.EDGE_STUB_PORT ?? 8787),
  vars: {
    DELIVERY_KEYS: JSON.stringify({
      [required('DELIVERY_SIGNING_KEY_ID')]: required(
        'DELIVERY_SIGNING_SECRET',
      ),
    }),
    ALLOWED_ORIGINS:
      process.env.EDGE_STUB_ALLOWED_ORIGINS ?? 'http://localhost:4200',
  },
  storage: {
    endpoint: process.env.STORAGE_ENDPOINT,
    region: process.env.STORAGE_REGION ?? 'us-east-1',
    accessKeyId: required('STORAGE_ACCESS_KEY_ID'),
    secretAccessKey: required('STORAGE_SECRET_ACCESS_KEY'),
    forcePathStyle: process.env.STORAGE_FORCE_PATH_STYLE === 'true',
    bucket: required('STORAGE_OUTPUTS_BUCKET'),
  },
});
console.log(
  `Edge stub on ${stub.url} (outputs: ${process.env.STORAGE_OUTPUTS_BUCKET})`,
);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void stub.close().then(() => process.exit(0)));
}
