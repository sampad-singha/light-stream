import { envSchema } from './env.schema.js';

const required = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  STORAGE_ACCESS_KEY_ID: 'key',
  STORAGE_SECRET_ACCESS_KEY: 'secret',
  STORAGE_ORIGINALS_BUCKET: 'streaming-originals',
  STORAGE_OUTPUTS_BUCKET: 'streaming-outputs',
  SERVICE_AUTH_CURRENT_KID: 'main-2026-11',
  SERVICE_AUTH_CURRENT_PUBLIC_KEY:
    'MCowBQYDK2VwAyEAGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE=',
};
const previous = {
  SERVICE_AUTH_PREVIOUS_KID: 'main-2026-05',
  SERVICE_AUTH_PREVIOUS_PUBLIC_KEY:
    'MCowBQYDK2VwAyEA11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=',
};

describe('envSchema: service auth and idempotency', () => {
  it('defaults the claims, lifetime, skew and idempotency settings', () => {
    expect(envSchema.parse(required)).toMatchObject({
      SERVICE_AUTH_ALGORITHM: 'EdDSA',
      SERVICE_AUTH_ISSUER: 'course-academy-main',
      SERVICE_AUTH_AUDIENCE: 'streaming-service',
      SERVICE_AUTH_SUBJECT: 'main-app',
      SERVICE_AUTH_TOKEN_MAX_LIFETIME_SECONDS: 300,
      SERVICE_AUTH_CLOCK_SKEW_SECONDS: 30,
      IDEMPOTENCY_RETENTION_HOURS: 24,
      IDEMPOTENCY_LOCK_TTL_SECONDS: 60,
      IDEMPOTENCY_RETRY_AFTER_SECONDS: 1,
    });
  });

  it.each(['RS256', 'HS256', 'none'])(
    'pins the algorithm: refuses %s',
    (alg) => {
      expect(
        envSchema.safeParse({ ...required, SERVICE_AUTH_ALGORITHM: alg })
          .success,
      ).toBe(false);
    },
  );

  it('accepts a previous key for rotation', () => {
    expect(envSchema.safeParse({ ...required, ...previous }).success).toBe(
      true,
    );
  });

  it.each(['SERVICE_AUTH_PREVIOUS_KID', 'SERVICE_AUTH_PREVIOUS_PUBLIC_KEY'])(
    'refuses %s without its partner',
    (key) => {
      const result = envSchema.safeParse({
        ...required,
        [key]: previous[key as keyof typeof previous],
      });

      expect(result.success).toBe(false);
    },
  );

  it('refuses a previous kid equal to the current one', () => {
    const result = envSchema.safeParse({
      ...required,
      ...previous,
      SERVICE_AUTH_PREVIOUS_KID: required.SERVICE_AUTH_CURRENT_KID,
    });

    expect(result.error?.issues[0]?.path).toEqual([
      'SERVICE_AUTH_PREVIOUS_KID',
    ]);
  });

  it.each(['has space', 'x'.repeat(65), ''])('refuses the kid "%s"', (kid) => {
    expect(
      envSchema.safeParse({ ...required, SERVICE_AUTH_CURRENT_KID: kid })
        .success,
    ).toBe(false);
  });
});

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

describe('envSchema: upload sessions', () => {
  const MiB = 1024 ** 2;
  const GiB = 1024 ** 3;
  const parse = (extra: Record<string, string>) =>
    envSchema.safeParse({ ...required, ...extra });

  it('defaults the policy per asset type, the multipart layout and the lifetimes', () => {
    expect(envSchema.parse(required)).toMatchObject({
      UPLOAD_VIDEO_MAX_SIZE: 20 * GiB,
      UPLOAD_VIDEO_CONTENT_TYPES: ['video/*'],
      UPLOAD_DOCUMENT_MAX_SIZE: 200 * MiB,
      UPLOAD_DOCUMENT_CONTENT_TYPES: [
        'application/pdf',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ],
      UPLOAD_IMAGE_MAX_SIZE: 50 * MiB,
      UPLOAD_IMAGE_CONTENT_TYPES: ['image/jpeg', 'image/png', 'image/webp'],
      UPLOAD_FILE_MAX_SIZE: 2 * GiB,
      UPLOAD_FILE_CONTENT_TYPES: ['*/*'],
      UPLOAD_MULTIPART_THRESHOLD: 64 * MiB,
      UPLOAD_PART_SIZE: 64 * MiB,
      UPLOAD_SESSION_TTL_SECONDS: 86_400,
      UPLOAD_URL_TTL_SECONDS: 3600,
      UPLOAD_EXPIRY_GRACE_SECONDS: 300,
    });
  });

  it('reads sizes with binary units and content types as a lowercase list', () => {
    const result = parse({
      UPLOAD_IMAGE_MAX_SIZE: '10MiB',
      UPLOAD_IMAGE_CONTENT_TYPES: 'image/PNG, image/gif ,',
    });

    expect(result.success && result.data).toMatchObject({
      UPLOAD_IMAGE_MAX_SIZE: 10 * MiB,
      UPLOAD_IMAGE_CONTENT_TYPES: ['image/png', 'image/gif'],
    });
  });

  it.each([
    ['UPLOAD_VIDEO_MAX_SIZE', '20GB'],
    ['UPLOAD_IMAGE_CONTENT_TYPES', 'png'],
    ['UPLOAD_IMAGE_CONTENT_TYPES', ' , '],
    ['UPLOAD_PART_SIZE', '4MiB'],
    ['UPLOAD_PART_SIZE', '6GiB'],
    ['UPLOAD_MULTIPART_THRESHOLD', '6GiB'],
    ['UPLOAD_URL_TTL_SECONDS', String(7 * 24 * 3600 + 1)],
  ])('refuses %s=%s', (key, value) => {
    expect(parse({ [key]: value }).success).toBe(false);
  });

  it('refuses a size limit that would need more than 10 000 parts', () => {
    const result = parse({ UPLOAD_PART_SIZE: '5MiB' }); // 20 GiB / 5 MiB = 4096 parts: fine
    expect(result.success).toBe(true);

    const tooBig = parse({
      UPLOAD_PART_SIZE: '5MiB',
      UPLOAD_VIDEO_MAX_SIZE: '50GiB',
    });
    expect(tooBig.success).toBe(false);
    expect(tooBig.error?.issues[0]?.path).toEqual(['UPLOAD_VIDEO_MAX_SIZE']);
  });
});
