import { loadEnv } from 'vite';

/**
 * Resolves the integration-test database URL and refuses anything that could be the dev
 * database: the database name must end in `_test` and differ from DATABASE_URL's.
 */
export function resolveTestDatabaseUrl(): string {
  const fileEnv = loadEnv('test', process.cwd(), '');
  const testUrl = process.env.TEST_DATABASE_URL ?? fileEnv.TEST_DATABASE_URL;
  const devUrl = process.env.DATABASE_URL ?? fileEnv.DATABASE_URL;

  if (!testUrl) {
    throw new Error(
      'TEST_DATABASE_URL is not set (see .env.example). Refusing to run integration tests.',
    );
  }
  const testDb = databaseName(testUrl);
  assertTestDatabaseName(testDb);
  if (
    devUrl &&
    databaseName(devUrl) === testDb &&
    new URL(devUrl).host === new URL(testUrl).host
  ) {
    throw new Error(
      `TEST_DATABASE_URL points at the same database as DATABASE_URL (${testDb}).`,
    );
  }
  return testUrl;
}

export function databaseName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
}

export function assertTestDatabaseName(name: string): void {
  if (!name.endsWith('_test')) {
    throw new Error(
      `Refusing to use database "${name}" for tests: its name must end in "_test".`,
    );
  }
}

export interface TestStorageBuckets {
  originals: string;
  outputs: string;
}

/**
 * Resolves the integration-test buckets and refuses anything that could be a real bucket:
 * names must contain "test" and differ from the dev buckets in STORAGE_*_BUCKET.
 */
export function resolveTestStorageBuckets(): TestStorageBuckets {
  const get = envReader();
  const originals = get('TEST_STORAGE_ORIGINALS_BUCKET');
  const outputs = get('TEST_STORAGE_OUTPUTS_BUCKET');
  if (!originals || !outputs) {
    throw new Error(
      'TEST_STORAGE_ORIGINALS_BUCKET and TEST_STORAGE_OUTPUTS_BUCKET must be set (see .env.example).',
    );
  }
  const devBuckets = [
    get('STORAGE_ORIGINALS_BUCKET'),
    get('STORAGE_OUTPUTS_BUCKET'),
  ];
  for (const bucket of [originals, outputs]) {
    assertTestBucketName(bucket);
    if (devBuckets.includes(bucket)) {
      throw new Error(
        `Test bucket "${bucket}" is also configured as a dev bucket.`,
      );
    }
  }
  return { originals, outputs };
}

export function assertTestBucketName(bucket: string): void {
  if (!bucket.includes('test')) {
    throw new Error(
      `Refusing to use bucket "${bucket}" for tests: its name must contain "test".`,
    );
  }
}

/** Reads a variable from the real environment first, then from the .env files. */
export function envReader(): (key: string) => string | undefined {
  const fileEnv = loadEnv('test', process.cwd(), '');
  return (key) => process.env[key] ?? fileEnv[key];
}
