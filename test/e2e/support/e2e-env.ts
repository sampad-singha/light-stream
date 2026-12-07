/**
 * The E2E stack's addresses and the run's secrets, as seen from the test process on the host
 * (docker-compose.e2e.yml uses the same variables). Every port has a default and can be moved
 * with its E2E_* variable; secrets are generated per run by vitest.config.e2e.ts.
 */
/** The Compose project: `light-stream-e2e`, or the load stack's (ops/load/run.ts). */
export const E2E_PROJECT =
  process.env.E2E_COMPOSE_PROJECT ?? 'light-stream-e2e';

function port(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new Error(`${name} is not a port: ${process.env[name]}`);
  }
  return value;
}

function secret(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set: run the suite with npm run test:e2e`);
  }
  return value;
}

export function e2eSettings() {
  const ports = {
    api: port('E2E_API_PORT', 43_000),
    apiHealth: port('E2E_API_HEALTH_PORT', 43_002),
    workerHealth: port('E2E_WORKER_HEALTH_PORT', 43_001),
    postgres: port('E2E_POSTGRES_PORT', 45_432),
    redis: port('E2E_REDIS_PORT', 46_380),
    minio: port('E2E_MINIO_PORT', 47_000),
    toxiproxy: port('E2E_TOXIPROXY_PORT', 48_474),
    fakeMain: port('E2E_FAKE_MAIN_PORT', 44_600),
    fakeCloudflare: port('E2E_FAKE_CLOUDFLARE_PORT', 44_601),
    edge: port('E2E_EDGE_PORT', 44_602),
  };
  return {
    ports,
    apiUrl: `http://127.0.0.1:${ports.api}/internal/v1`,
    apiHealthUrl: `http://127.0.0.1:${ports.api}/health`,
    apiMetricsUrl: `http://127.0.0.1:${ports.apiHealth}/metrics`,
    workerHealthUrl: `http://127.0.0.1:${ports.workerHealth}/health`,
    workerMetricsUrl: `http://127.0.0.1:${ports.workerHealth}/metrics`,
    toxiproxyUrl: `http://127.0.0.1:${ports.toxiproxy}`,
    /** The E2E database (a `_test` name in its own container), from the host. */
    databaseUrl: `postgresql://streaming:streaming@127.0.0.1:${ports.postgres}/streaming_e2e_test`,
    /** The E2E Redis (its own container), logical database 15, from the host. */
    redisUrl: `redis://127.0.0.1:${ports.redis}/15`,
    queuePrefix: 'streaming-e2e-test',
    /** MinIO (default), or a real R2 bucket for the release check (vitest.config.e2e-r2.ts). */
    provider: (process.env.E2E_STORAGE === 'r2' ? 'r2' : 'minio') as
      'r2' | 'minio',
    storage:
      process.env.E2E_STORAGE === 'r2'
        ? {
            endpoint: secret('E2E_R2_ENDPOINT'),
            region: 'auto',
            accessKeyId: secret('E2E_R2_ACCESS_KEY_ID'),
            secretAccessKey: secret('E2E_R2_SECRET_ACCESS_KEY'),
            forcePathStyle: false,
            originals: secret('E2E_R2_BUCKET'),
            outputs:
              process.env.E2E_R2_OUTPUTS_BUCKET || secret('E2E_R2_BUCKET'),
          }
        : {
            endpoint: `http://127.0.0.1:${ports.minio}`,
            region: 'us-east-1',
            accessKeyId: 'minioadmin',
            secretAccessKey: 'minioadmin',
            forcePathStyle: true,
            originals:
              process.env.E2E_ORIGINALS_BUCKET ??
              'streaming-e2e-test-originals',
            outputs:
              process.env.E2E_OUTPUTS_BUCKET ?? 'streaming-e2e-test-outputs',
          },
    /** Where the fakes listen: every interface, so containers reach them (host.docker.internal). */
    fakeHost: process.env.E2E_FAKE_HOST ?? '0.0.0.0',
    secrets: {
      webhookKeyId: 'e2e-webhook',
      webhook: secret('E2E_WEBHOOK_SECRET'),
      deliveryKeyId: 'e2e-delivery',
      delivery: secret('E2E_DELIVERY_SECRET'),
      cloudflareToken: secret('E2E_CLOUDFLARE_TOKEN'),
    },
  };
}

export type E2ESettings = ReturnType<typeof e2eSettings>;
