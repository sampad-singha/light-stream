import { envSchema } from './env.schema.js';

const required = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  STORAGE_ACCESS_KEY_ID: 'key',
  STORAGE_SECRET_ACCESS_KEY: 'secret',
  STORAGE_ORIGINALS_BUCKET: 'streaming-originals',
  STORAGE_OUTPUTS_BUCKET: 'streaming-outputs',
};

describe('envSchema', () => {
  it('applies defaults and coerces numbers', () => {
    const env = envSchema.parse({ ...required, API_PORT: '8080' });

    expect(env.API_PORT).toBe(8080);
    expect(env.WORKER_HEALTH_PORT).toBe(3001);
    expect(env.NODE_ENV).toBe('development');
    expect(env.LOG_FORMAT).toBe('json');
    expect(env.HEALTH_CHECK_TIMEOUT_MS).toBe(1000);
    expect(env.STORAGE_REGION).toBe('us-east-1');
    expect(env.STORAGE_FORCE_PATH_STYLE).toBe(false);
    expect(env.STORAGE_ENDPOINT).toBeUndefined();
  });

  it.each(Object.keys(required))('fails fast when %s is missing', (key) => {
    const env: Record<string, string> = { ...required };
    delete env[key];

    const result = envSchema.safeParse(env);

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual([key]);
  });

  it('rejects a database URL with the wrong protocol', () => {
    expect(
      envSchema.safeParse({ ...required, DATABASE_URL: 'mysql://localhost/db' })
        .success,
    ).toBe(false);
  });

  it('rejects an out-of-range port', () => {
    expect(
      envSchema.safeParse({ ...required, API_PORT: '70000' }).success,
    ).toBe(false);
  });

  it.each([
    ['true', true],
    ['false', false],
    ['1', true],
    ['0', false],
  ])('parses STORAGE_FORCE_PATH_STYLE=%s as %s', (raw, expected) => {
    const env = envSchema.parse({ ...required, STORAGE_FORCE_PATH_STYLE: raw });

    expect(env.STORAGE_FORCE_PATH_STYLE).toBe(expected);
  });

  it('rejects a STORAGE_FORCE_PATH_STYLE that is not a boolean', () => {
    expect(
      envSchema.safeParse({ ...required, STORAGE_FORCE_PATH_STYLE: 'maybe' })
        .success,
    ).toBe(false);
  });

  it.each(['Streaming', 'ab', 'bucket_name', '-leading', 'trailing-'])(
    'rejects the bucket name "%s"',
    (bucket) => {
      expect(
        envSchema.safeParse({ ...required, STORAGE_OUTPUTS_BUCKET: bucket })
          .success,
      ).toBe(false);
    },
  );

  it('accepts an http(s) storage endpoint only', () => {
    expect(
      envSchema.safeParse({
        ...required,
        STORAGE_ENDPOINT: 'http://localhost:9000',
      }).success,
    ).toBe(true);
    expect(
      envSchema.safeParse({ ...required, STORAGE_ENDPOINT: 'ftp://localhost' })
        .success,
    ).toBe(false);
  });
});
