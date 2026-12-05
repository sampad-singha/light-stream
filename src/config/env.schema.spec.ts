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
      UPLOAD_FILE_CONTENT_TYPES: [
        'application/zip',
        'text/csv',
        'text/plain',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/json',
      ],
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

describe('envSchema: object events and inbox retention', () => {
  const cloudflare = {
    OBJECT_EVENTS_SOURCE: 'cloudflare-queue',
    CLOUDFLARE_ACCOUNT_ID: 'acc',
    CLOUDFLARE_QUEUE_ID: 'queue',
    CLOUDFLARE_API_TOKEN: 'token',
  };
  const parse = (extra: Record<string, string>) =>
    envSchema.safeParse({ ...required, ...extra });

  it('defaults to no event source, with the consumer settings and 7-day inbox retention', () => {
    expect(envSchema.parse(required)).toMatchObject({
      OBJECT_EVENTS_SOURCE: 'none',
      OBJECT_EVENTS_CONSUMER_ENABLED: true,
      OBJECT_EVENTS_BATCH_SIZE: 10,
      OBJECT_EVENTS_VISIBILITY_TIMEOUT_SECONDS: 60,
      OBJECT_EVENTS_POLL_INTERVAL_MS: 5000,
      CLOUDFLARE_API_BASE_URL: 'https://api.cloudflare.com/client/v4',
      CLOUDFLARE_QUEUE_MESSAGE_RETENTION_SECONDS: 4 * 24 * 3600,
      INBOX_RETENTION_DAYS: 7,
    });
  });

  it('accepts a complete Cloudflare Queue setup', () => {
    expect(parse(cloudflare).success).toBe(true);
  });

  it.each([
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_QUEUE_ID',
    'CLOUDFLARE_API_TOKEN',
  ] as const)('requires %s for the Cloudflare source', (key) => {
    const result = parse({ ...cloudflare, [key]: '' });
    const withoutKey = { ...cloudflare } as Record<string, string>;
    delete withoutKey[key];

    expect(result.success).toBe(false);
    expect(parse(withoutKey).error?.issues[0]?.path).toEqual([key]);
  });

  it('refuses inbox retention that is not longer than the queue retention', () => {
    const equal = parse({ ...cloudflare, INBOX_RETENTION_DAYS: '4' }); // 4 days = the queue default
    const longQueue = parse({
      ...cloudflare,
      CLOUDFLARE_QUEUE_MESSAGE_RETENTION_SECONDS: String(14 * 24 * 3600),
    });

    expect(equal.error?.issues[0]?.path).toEqual(['INBOX_RETENTION_DAYS']);
    expect(longQueue.error?.issues[0]?.path).toEqual(['INBOX_RETENTION_DAYS']);
    expect(parse({ ...cloudflare, INBOX_RETENTION_DAYS: '5' }).success).toBe(
      true,
    );
  });

  it('does not apply the queue rules when events are off', () => {
    expect(parse({ INBOX_RETENTION_DAYS: '1' }).success).toBe(true);
  });

  it.each([
    ['OBJECT_EVENTS_SOURCE', 'minio'],
    ['OBJECT_EVENTS_BATCH_SIZE', '101'],
    ['OBJECT_EVENTS_BATCH_SIZE', '0'],
    ['OBJECT_EVENTS_VISIBILITY_TIMEOUT_SECONDS', String(12 * 3600 + 1)],
  ])('refuses %s=%s', (key, value) => {
    expect(parse({ [key]: value }).success).toBe(false);
  });
});

describe('envSchema: job queue', () => {
  const parse = (env: Record<string, string>) =>
    envSchema.safeParse({ ...required, ...env });
  const MIN = 60_000;

  it('defaults the policy per queue, backoff, retention and worker settings', () => {
    expect(envSchema.parse(required)).toMatchObject({
      JOB_QUEUE_PREFIX: 'streaming',
      JOB_ENQUEUE_TIMEOUT: 5000,
      JOB_CONSUMERS_ENABLED: true,
      JOB_VIDEO_ATTEMPTS: 3,
      JOB_VIDEO_TIMEOUT: 120 * MIN,
      JOB_VIDEO_CONCURRENCY: 1,
      JOB_DOCUMENT_ATTEMPTS: 5,
      JOB_DOCUMENT_TIMEOUT: 10 * MIN,
      JOB_DOCUMENT_CONCURRENCY: 4,
      JOB_IMAGE_ATTEMPTS: 5,
      JOB_IMAGE_TIMEOUT: 10 * MIN,
      JOB_IMAGE_CONCURRENCY: 4,
      JOB_MAINTENANCE_ATTEMPTS: 3,
      JOB_MAINTENANCE_TIMEOUT: 15 * MIN,
      JOB_MAINTENANCE_CONCURRENCY: 1,
      JOB_BACKOFF_BASE: 30_000,
      JOB_BACKOFF_MAX: 30 * MIN,
      JOB_BACKOFF_JITTER: 0.2,
      JOB_KEEP_COMPLETED: 24 * 60 * MIN,
      JOB_KEEP_FAILED: 14 * 24 * 60 * MIN,
      JOB_LOCK_DURATION: 30_000,
      JOB_STALLED_CHECK_INTERVAL: 30_000,
      JOB_MAX_STALLED_COUNT: 1,
      JOB_ABORT_GRACE: 30_000,
      JOB_SHUTDOWN_GRACE: 20_000,
    });
  });

  it('reads durations with their unit', () => {
    expect(
      parse({
        JOB_VIDEO_TIMEOUT: '90m',
        JOB_BACKOFF_BASE: '500ms',
        JOB_KEEP_FAILED: '30d',
        JOB_CONSUMERS_ENABLED: 'false',
      }).data,
    ).toMatchObject({
      JOB_VIDEO_TIMEOUT: 90 * MIN,
      JOB_BACKOFF_BASE: 500,
      JOB_KEEP_FAILED: 30 * 24 * 60 * MIN,
      JOB_CONSUMERS_ENABLED: false,
    });
  });

  it('refuses a backoff base longer than its max', () => {
    expect(
      parse({ JOB_BACKOFF_BASE: '1h', JOB_BACKOFF_MAX: '30m' }).error?.issues[0]
        ?.path,
    ).toEqual(['JOB_BACKOFF_BASE']);
    expect(
      parse({ JOB_BACKOFF_BASE: '30m', JOB_BACKOFF_MAX: '30m' }).success,
    ).toBe(true);
  });

  it.each([
    ['JOB_VIDEO_TIMEOUT', '7200'],
    ['JOB_VIDEO_TIMEOUT', '0s'],
    ['JOB_DOCUMENT_ATTEMPTS', '0'],
    ['JOB_IMAGE_CONCURRENCY', '0'],
    ['JOB_BACKOFF_JITTER', '1.5'],
    ['JOB_BACKOFF_JITTER', '-0.1'],
    ['JOB_MAX_STALLED_COUNT', '-1'],
    ['JOB_QUEUE_PREFIX', 'has:colon'],
  ])('refuses %s=%s', (key, value) => {
    expect(parse({ [key]: value }).success).toBe(false);
  });
});

describe('envSchema: processing pipelines', () => {
  const parse = (env: Record<string, string>) =>
    envSchema.safeParse({ ...required, ...env });

  it('defaults the validation, image and FFmpeg settings', () => {
    expect(envSchema.parse(required)).toMatchObject({
      VALIDATION_HEAD_SIZE: 64 * 1024,
      VALIDATION_ZIP_MAX_DIRECTORY_SIZE: 16 * 1024 ** 2,
      VALIDATION_ZIP_MAX_ENTRIES: 65_535,
      IMAGE_MAX_PIXELS: 50_000_000,
      IMAGE_VARIANTS_ENABLED: false,
      IMAGE_VARIANT_WIDTHS: [320, 640, 1280],
      IMAGE_VARIANT_QUALITY: 80,
      FFMPEG_PATH: 'ffmpeg',
      FFPROBE_PATH: 'ffprobe',
    });
  });

  it('reads variant widths as a list of numbers', () => {
    expect(
      parse({
        IMAGE_VARIANT_WIDTHS: ' 480, 960 ',
        IMAGE_VARIANTS_ENABLED: 'true',
      }).data,
    ).toMatchObject({
      IMAGE_VARIANT_WIDTHS: [480, 960],
      IMAGE_VARIANTS_ENABLED: true,
    });
  });

  it.each([
    ['IMAGE_VARIANT_WIDTHS', ''],
    ['IMAGE_VARIANT_WIDTHS', '320,wide'],
    ['IMAGE_VARIANT_WIDTHS', '8'],
    ['IMAGE_VARIANT_QUALITY', '0'],
    ['IMAGE_MAX_PIXELS', '0'],
    ['VALIDATION_HEAD_SIZE', '64KB'],
    ['FFPROBE_PATH', ''],
  ])('refuses %s=%j', (key, value) => {
    expect(parse({ [key]: value }).success).toBe(false);
  });

  it.each(['DOCUMENT', 'IMAGE', 'FILE'])(
    'caps UPLOAD_%s_MAX_SIZE at 5 GiB (one server-side copy)',
    (type) => {
      const key = `UPLOAD_${type}_MAX_SIZE`;
      expect(parse({ [key]: '5GiB' }).success).toBe(true);
      expect(parse({ [key]: '6GiB' }).error?.issues[0]?.path).toEqual([key]);
    },
  );
});

describe('envSchema: video transcoding', () => {
  const parse = (env: Record<string, string>) =>
    envSchema.safeParse({ ...required, ...env });
  const MIN = 60_000;

  it('defaults the profile, limits, timeouts, disk admission and progress', () => {
    expect(envSchema.parse(required)).toMatchObject({
      VIDEO_PROFILE_VERSION: 1,
      VIDEO_MAX_DURATION: 6 * 60 * MIN,
      VIDEO_MAX_LONG_SIDE: 3840,
      VIDEO_MAX_SHORT_SIDE: 2160,
      TRANSCODE_TIMEOUT_FACTOR: 2,
      TRANSCODE_TIMEOUT_EXTRA: 15 * MIN,
      TRANSCODE_TIMEOUT_MIN: 30 * MIN,
      TRANSCODE_TIMEOUT_MAX: 12 * 60 * MIN,
      FFMPEG_STALL_TIMEOUT: 10 * MIN,
      VIDEO_DISK_SOURCE_FACTOR: 2,
      VIDEO_DISK_HEADROOM: 5 * 1024 ** 3,
      VIDEO_DISK_RETRY_DELAY: 2 * MIN,
      VIDEO_DISK_MAX_WAIT: 6 * 60 * MIN,
      PROGRESS_WRITE_INTERVAL: 10_000,
      WORKER_TEMP_DIR: expect.stringContaining('light-stream-work'),
    });
  });

  it('refuses a profile version that does not exist', () => {
    expect(
      parse({ VIDEO_PROFILE_VERSION: '2' }).error?.issues[0]?.path,
    ).toEqual(['VIDEO_PROFILE_VERSION']);
  });

  it('refuses a minimum timeout above the maximum', () => {
    expect(
      parse({ TRANSCODE_TIMEOUT_MIN: '13h' }).error?.issues[0]?.path,
    ).toEqual(['TRANSCODE_TIMEOUT_MIN']);
  });

  it.each([
    ['VIDEO_MAX_DURATION', '21600'],
    ['VIDEO_DISK_HEADROOM', '5GB'],
    ['TRANSCODE_TIMEOUT_FACTOR', '0'],
    ['VIDEO_MAX_LONG_SIDE', '0'],
  ])('refuses %s=%s', (key, value) => {
    expect(parse({ [key]: value }).success).toBe(false);
  });
});

describe('envSchema: pipeline switches, poster and thumbnails', () => {
  const parse = (env: Record<string, string>) =>
    envSchema.safeParse({ ...required, ...env });

  it('switches video off and the others on by default; posters and thumbnails as ADR 021', () => {
    expect(envSchema.parse(required)).toMatchObject({
      PIPELINE_VIDEO_ENABLED: false,
      PIPELINE_DOCUMENT_ENABLED: true,
      PIPELINE_IMAGE_ENABLED: true,
      PIPELINE_FILE_ENABLED: true,
      PIPELINE_DISABLED_RECHECK: 10 * 60_000,
      POSTER_MAX_WIDTH: 1280,
      POSTER_QUALITY: 80,
      POSTER_BLACK_LUMA_MAX: 20,
      POSTER_FLAT_STDEV_MAX: 5,
      THUMBNAILS_ENABLED: true,
      THUMBNAIL_INTERVAL: 10_000,
      THUMBNAIL_WIDTH: 160,
      THUMBNAIL_COLUMNS: 10,
      THUMBNAIL_ROWS: 10,
      THUMBNAIL_QUALITY: 70,
    });
  });

  it('reads the switches as booleans, and "false" as false', () => {
    expect(
      parse({
        PIPELINE_VIDEO_ENABLED: 'true',
        PIPELINE_IMAGE_ENABLED: 'false',
        THUMBNAILS_ENABLED: '0',
        THUMBNAIL_INTERVAL: '5s',
      }).data,
    ).toMatchObject({
      PIPELINE_VIDEO_ENABLED: true,
      PIPELINE_IMAGE_ENABLED: false,
      THUMBNAILS_ENABLED: false,
      THUMBNAIL_INTERVAL: 5_000,
    });
  });

  it.each([
    ['PIPELINE_VIDEO_ENABLED', 'maybe'],
    ['PIPELINE_DISABLED_RECHECK', '600'],
    ['POSTER_MAX_WIDTH', '32'],
    ['POSTER_QUALITY', '101'],
    ['POSTER_BLACK_LUMA_MAX', '-1'],
    ['THUMBNAIL_WIDTH', '0'],
    ['THUMBNAIL_COLUMNS', '21'],
    ['THUMBNAIL_INTERVAL', 'often'],
  ])('refuses %s=%s', (key, value) => {
    expect(parse({ [key]: value }).success).toBe(false);
  });
});

describe('envSchema: webhooks and the outbox', () => {
  const parse = (env: Record<string, string>) =>
    envSchema.safeParse({ ...required, ...env });
  const webhook = {
    WEBHOOK_URL: 'https://main.example.test/webhooks/streaming',
    WEBHOOK_SIGNING_KEY_ID: 'wh-2026-12',
    WEBHOOK_SIGNING_SECRET: 'q0dJ3m6Wb0r5o7pQyB8xg1Vf2uN4kL9sT3hR6cE1aZw=',
  };
  const issuePaths = (env: Record<string, string>) =>
    parse(env).error?.issues.map((issue) => issue.path.join('.')) ?? [];

  it('defaults to no endpoint and ADR 022’s delivery settings', () => {
    const env = envSchema.parse(required);

    expect(env.WEBHOOK_URL).toBeUndefined();
    expect(env).toMatchObject({
      WEBHOOK_DISPATCHER_ENABLED: true,
      WEBHOOK_REQUEST_TIMEOUT: 10_000,
      WEBHOOK_BATCH_SIZE: 50,
      WEBHOOK_CONCURRENCY: 10,
      WEBHOOK_LEASE: 60_000,
      WEBHOOK_POLL_BUSY_INTERVAL: 1_000,
      WEBHOOK_POLL_IDLE_MIN: 2_000,
      WEBHOOK_POLL_IDLE_MAX: 5_000,
      WEBHOOK_RETRY_SCHEDULE: [
        10_000, 30_000, 60_000, 300_000, 900_000, 1_800_000, 3_600_000,
      ],
      WEBHOOK_RETRY_JITTER: 0.2,
      WEBHOOK_RETRY_WINDOW: 24 * 3_600_000,
      WEBHOOK_MISCONFIGURED_ALERT_AFTER: 5,
      WEBHOOK_REPLAY_MAX_EVENTS: 10_000,
      OUTBOX_SENT_RETENTION: 30 * 86_400_000,
      OUTBOX_DEAD_RETENTION: 90 * 86_400_000,
    });
  });

  it('accepts an endpoint with its key id and secret', () => {
    expect(parse(webhook).data).toMatchObject(webhook);
  });

  it.each(['WEBHOOK_SIGNING_KEY_ID', 'WEBHOOK_SIGNING_SECRET'])(
    'requires %s when WEBHOOK_URL is set',
    (key) => {
      const { [key as keyof typeof webhook]: _omitted, ...rest } = webhook;
      expect(issuePaths(rest)).toEqual([key]);
    },
  );

  it('parses the retry schedule as a list of durations', () => {
    expect(
      parse({ WEBHOOK_RETRY_SCHEDULE: '500ms, 1s,2m' }).data
        ?.WEBHOOK_RETRY_SCHEDULE,
    ).toEqual([500, 1_000, 120_000]);
  });

  it('refuses a lease shorter than two request timeouts', () => {
    expect(
      issuePaths({ WEBHOOK_REQUEST_TIMEOUT: '30s', WEBHOOK_LEASE: '59s' }),
    ).toEqual(['WEBHOOK_LEASE']);
  });

  it('refuses an idle minimum above the maximum', () => {
    expect(
      issuePaths({ WEBHOOK_POLL_IDLE_MIN: '10s', WEBHOOK_POLL_IDLE_MAX: '5s' }),
    ).toEqual(['WEBHOOK_POLL_IDLE_MIN']);
  });

  it.each([
    ['WEBHOOK_URL', 'ftp://main.example.test/hook'],
    ['WEBHOOK_URL', 'not a url'],
    ['WEBHOOK_SIGNING_SECRET', 'too-short-secret'],
    ['WEBHOOK_SIGNING_KEY_ID', 'has spaces'],
    ['WEBHOOK_RETRY_SCHEDULE', ''],
    ['WEBHOOK_RETRY_SCHEDULE', '10s,soon'],
    ['WEBHOOK_RETRY_SCHEDULE', '10'],
    ['WEBHOOK_RETRY_JITTER', '1.5'],
    ['WEBHOOK_BATCH_SIZE', '0'],
    ['WEBHOOK_CONCURRENCY', '65'],
    ['WEBHOOK_REPLAY_MAX_EVENTS', '0'],
    ['WEBHOOK_RETRY_WINDOW', '5s'],
  ])('refuses %s=%j', (key, value) => {
    expect(parse({ ...webhook, [key]: value }).success).toBe(false);
  });
});

describe('envSchema: delivery and the edge deny list', () => {
  const parse = (env: Record<string, string>) =>
    envSchema.safeParse({ ...required, ...env });
  const issuePaths = (env: Record<string, string>) =>
    parse(env).error?.issues.map((issue) => issue.path.join('.')) ?? [];
  const delivery = {
    DELIVERY_BASE_URL: 'https://media.example.test',
    DELIVERY_SIGNING_KEY_ID: 'dk-2026-12',
    DELIVERY_SIGNING_SECRET: 'q0dJ3m6Wb0r5o7pQyB8xg1Vf2uN4kL9sT3hR6cE1aZw=',
  };

  it('defaults to no delivery, no deny list and ADR 023’s lifetimes', () => {
    const env = envSchema.parse(required);

    expect(env.DELIVERY_BASE_URL).toBeUndefined();
    expect(env).toMatchObject({
      DELIVERY_PLAY_TTL_EXTRA: 3_600_000,
      DELIVERY_PLAY_TTL_MIN: 3_600_000,
      DELIVERY_PLAY_TTL_MAX: 6 * 3_600_000,
      DELIVERY_VIEW_TTL: 24 * 3_600_000,
      DELIVERY_DOWNLOAD_TTL: 3_600_000,
      EDGE_DENY_LIST: 'none',
      EDGE_DENY_LIST_TTL: 24 * 3_600_000,
    });
  });

  it('accepts a base URL with its key id and secret', () => {
    expect(parse(delivery).success).toBe(true);
  });

  it.each(Object.keys(delivery))(
    'requires the others when only %s is missing',
    (key) => {
      const { [key as keyof typeof delivery]: _omitted, ...rest } = delivery;
      expect(issuePaths(rest)).toEqual([key]);
    },
  );

  it('refuses token lifetimes over 24 h (the edge would refuse the tokens)', () => {
    expect(
      issuePaths({ DELIVERY_VIEW_TTL: '25h', EDGE_DENY_LIST_TTL: '2d' }),
    ).toEqual(['DELIVERY_VIEW_TTL']);
  });

  it('refuses a deny-list entry shorter than the longest token lifetime', () => {
    expect(issuePaths({ EDGE_DENY_LIST_TTL: '6h' })).toEqual([
      'EDGE_DENY_LIST_TTL',
    ]);
  });

  it('refuses a play minimum above the maximum', () => {
    expect(
      issuePaths({ DELIVERY_PLAY_TTL_MIN: '7h', DELIVERY_PLAY_TTL_MAX: '6h' }),
    ).toEqual(['DELIVERY_PLAY_TTL_MIN']);
  });

  it('requires the account, namespace and token for the Cloudflare KV deny list', () => {
    expect(issuePaths({ EDGE_DENY_LIST: 'cloudflare-kv' }).sort()).toEqual(
      [
        'CLOUDFLARE_ACCOUNT_ID',
        'CLOUDFLARE_KV_API_TOKEN',
        'CLOUDFLARE_KV_NAMESPACE_ID',
      ].sort(),
    );
    expect(
      parse({
        EDGE_DENY_LIST: 'cloudflare-kv',
        CLOUDFLARE_ACCOUNT_ID: 'acct',
        CLOUDFLARE_KV_NAMESPACE_ID: 'ns',
        CLOUDFLARE_KV_API_TOKEN: 'token',
      }).success,
    ).toBe(true);
  });

  it.each([
    ['DELIVERY_BASE_URL', 'media.example.test'],
    ['DELIVERY_SIGNING_SECRET', 'short'],
    ['DELIVERY_SIGNING_KEY_ID', 'has space'],
    ['EDGE_DENY_LIST', 'redis'],
  ])('refuses %s=%j', (key, value) => {
    expect(parse({ ...delivery, [key]: value }).success).toBe(false);
  });
});

describe('envSchema: references, deletion and garbage collection', () => {
  const parse = (env: Record<string, string>) =>
    envSchema.safeParse({ ...required, ...env });

  it('defaults to a 7-day GC in dry run, 500 per run, and a 90-day tombstone', () => {
    expect(envSchema.parse(required)).toMatchObject({
      PROCESSING_CANCEL_CHECK_INTERVAL: 10_000,
      ASSET_GC_MIN_AGE: 7 * 86_400_000,
      ASSET_GC_DRY_RUN: true,
      ASSET_GC_MAX_PER_RUN: 500,
      ASSET_DELETE_WAIT_FOR_JOBS: 15 * 60_000,
      ASSET_DELETE_RECHECK: 15_000,
      ASSET_TOMBSTONE_RETENTION: 90 * 86_400_000,
    });
  });

  it('switches the dry run off with "false"', () => {
    expect(parse({ ASSET_GC_DRY_RUN: 'false' }).data?.ASSET_GC_DRY_RUN).toBe(
      false,
    );
  });

  it('refuses a tombstone kept shorter than dead events', () => {
    expect(
      parse({ ASSET_TOMBSTONE_RETENTION: '30d' }).error?.issues.map((i) =>
        i.path.join('.'),
      ),
    ).toEqual(['ASSET_TOMBSTONE_RETENTION']);
    expect(
      parse({ ASSET_TOMBSTONE_RETENTION: '30d', OUTBOX_DEAD_RETENTION: '30d' })
        .success,
    ).toBe(true);
  });

  it.each([
    ['ASSET_GC_MAX_PER_RUN', '0'],
    ['ASSET_GC_MIN_AGE', '7'],
    ['ASSET_GC_DRY_RUN', 'perhaps'],
    ['PROCESSING_CANCEL_CHECK_INTERVAL', 'often'],
  ])('refuses %s=%j', (key, value) => {
    expect(parse({ [key]: value }).success).toBe(false);
  });
});

describe('envSchema: maintenance and reconciliation', () => {
  const parse = (env: Record<string, string>) =>
    envSchema.safeParse({ ...required, ...env });

  it('defaults to ADR 025’s schedule and thresholds', () => {
    expect(envSchema.parse(required)).toMatchObject({
      MAINTENANCE_ENABLED: true,
      MAINTENANCE_JITTER: 0.1,
      MAINTENANCE_LEASE: 120_000,
      MAINTENANCE_EXPIRE_SESSIONS_INTERVAL: 300_000,
      MAINTENANCE_MISSED_UPLOADS_INTERVAL: 300_000,
      MAINTENANCE_LOST_WORK_INTERVAL: 300_000,
      MAINTENANCE_OUTBOX_CHECK_INTERVAL: 300_000,
      MAINTENANCE_GC_INTERVAL: 3_600_000,
      MAINTENANCE_TEMP_DISK_INTERVAL: 3_600_000,
      MAINTENANCE_ORPHANS_INTERVAL: 86_400_000,
      MAINTENANCE_PURGES_INTERVAL: 86_400_000,
      LOST_QUEUED_AFTER: 300_000,
      LOST_PROCESSING_AFTER: 900_000,
      LOST_VIDEO_PROCESSING_AFTER: 1_800_000,
      LOST_DELETING_AFTER: 900_000,
      LOST_MAX_RECOVERIES: 3,
      MISSED_UPLOAD_MIN_AGE: 600_000,
      MISSED_UPLOAD_MAX_PER_RUN: 200,
      ORPHAN_GRACE: 86_400_000,
      ORPHAN_DRY_RUN: true,
      ORPHAN_MAX_PER_RUN: 500,
      OUTBOX_STALLED_AFTER: 300_000,
      PURGE_BATCH_SIZE: 5000,
    });
  });

  it.each([
    ['MAINTENANCE_LEASE', '10s'],
    ['MAINTENANCE_JITTER', '0.6'],
    ['LOST_PROCESSING_AFTER', '5s'],
    ['LOST_MAX_RECOVERIES', '-1'],
    ['PURGE_BATCH_SIZE', '0'],
    ['ORPHAN_DRY_RUN', 'maybe'],
  ])('refuses %s=%j', (key, value) => {
    expect(parse({ [key]: value }).success).toBe(false);
  });
});
