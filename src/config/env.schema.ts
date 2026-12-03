import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { byteSize } from './byte-size.js';
import { duration } from './duration.js';
import { ENCODING_PROFILES } from './encoding-profiles.js';

const port = z.coerce.number().int().min(1).max(65_535);
const positiveMs = z.coerce.number().int().positive();
const seconds = z.coerce.number().int().positive();
const attempts = z.coerce.number().int().min(1).max(100);
const concurrency = z.coerce.number().int().min(1).max(64);
/** S3 bucket naming rules (also accepted by R2 and MinIO). */
const bucketName = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
    'must be a valid S3 bucket name',
  );
/** A JWT `kid`: short and URL-safe. */
const keyId = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,64}$/, 'must be 1-64 of A-Z a-z 0-9 . _ -');
/** An Ed25519 public key: PEM (SPKI), or its base64 body on one line. Parsed at startup. */
const publicKey = z.string().min(40);
/**
 * Comma-separated MIME patterns: `type/subtype`, `type/*` or `*` + `/*` (any). Matched
 * case-insensitively against the declared content type.
 */
const contentTypePatterns = z
  .string()
  .transform((value) =>
    value
      .split(',')
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean),
  )
  .pipe(
    z
      .array(
        z
          .string()
          .regex(
            /^(\*\/\*|[a-z0-9][\w.+-]*\/(\*|[a-z0-9][\w.+-]*))$/,
            'must be type/subtype, type/* or */*',
          ),
      )
      .min(1, 'must list at least one content type'),
  );

/** Limits S3-compatible stores put on uploads (R2 and MinIO follow S3). */
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const MIN_PART_SIZE = 5 * MiB;
const MAX_PART_SIZE = 5 * GiB;
const MAX_SINGLE_PUT = 5 * GiB;
const MAX_SINGLE_COPY = 5 * GiB;
const MAX_PARTS = 10_000;
const MAX_PRESIGN_SECONDS = 7 * 24 * 60 * 60;
/** Defaults of duration variables, in milliseconds (what they parse to). */
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ASSET_TYPE_PREFIXES = ['VIDEO', 'DOCUMENT', 'IMAGE', 'FILE'] as const;

/** Every environment variable the service reads, each on its own: type, default, range. */
export const envShape = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),

  LOG_FORMAT: z.enum(['json', 'pretty']).default('json'),
  LOG_LEVEL: z.enum(['debug', 'log', 'warn', 'error']).default('log'),

  HOST: z.string().min(1).default('0.0.0.0'),
  API_PORT: port.default(3000),
  WORKER_HEALTH_PORT: port.default(3001),

  HEALTH_CHECK_TIMEOUT_MS: positiveMs.default(1000),
  SHUTDOWN_GRACE_MS: z.coerce.number().int().nonnegative().default(2000),

  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),

  // Object storage: any S3-compatible provider (MinIO locally, R2 or S3 in production).
  /** Unset means AWS S3's default endpoint for the region. */
  STORAGE_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
  /**
   * Endpoint used to sign URLs handed to browsers, when they reach storage on a different
   * host than the service does (e.g. `http://minio:9000` inside Docker vs `localhost`).
   */
  STORAGE_PRESIGN_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
  STORAGE_REGION: z.string().min(1).default('us-east-1'),
  STORAGE_ACCESS_KEY_ID: z.string().min(1),
  STORAGE_SECRET_ACCESS_KEY: z.string().min(1),
  STORAGE_FORCE_PATH_STYLE: z.stringbool().default(false),
  STORAGE_ORIGINALS_BUCKET: bucketName,
  STORAGE_OUTPUTS_BUCKET: bucketName,

  // Service-to-service auth: Main signs short-lived EdDSA JWTs; Streaming only verifies (ADR 014).
  /** The only accepted `alg`. Pinned: there is deliberately no other allowed value. */
  SERVICE_AUTH_ALGORITHM: z.enum(['EdDSA']).default('EdDSA'),
  SERVICE_AUTH_ISSUER: z.string().min(1).default('course-academy-main'),
  SERVICE_AUTH_AUDIENCE: z.string().min(1).default('streaming-service'),
  SERVICE_AUTH_SUBJECT: z.string().min(1).default('main-app'),
  /** Longest accepted `exp - iat`, and oldest accepted `iat`. */
  SERVICE_AUTH_TOKEN_MAX_LIFETIME_SECONDS: seconds.default(300),
  /** Leeway on `exp` and `iat` for clock drift between Main and Streaming. */
  SERVICE_AUTH_CLOCK_SKEW_SECONDS: z.coerce
    .number()
    .int()
    .nonnegative()
    .default(30),
  SERVICE_AUTH_CURRENT_KID: keyId,
  SERVICE_AUTH_CURRENT_PUBLIC_KEY: publicKey,
  /** The key being rotated out: accepted alongside the current one, so rotation needs no downtime. */
  SERVICE_AUTH_PREVIOUS_KID: keyId.optional(),
  SERVICE_AUTH_PREVIOUS_PUBLIC_KEY: publicKey.optional(),

  // Idempotency-Key handling for POSTs that create something (ADR 014).
  /** How long a completed response is replayed. A maintenance job purges older records. */
  IDEMPOTENCY_RETENTION_HOURS: z.coerce.number().int().positive().default(24),
  /** How long a crashed request's lock blocks its key before a retry may take over. */
  IDEMPOTENCY_LOCK_TTL_SECONDS: seconds.default(60),
  /** `Retry-After` sent with the 409 while the first request with a key is still running. */
  IDEMPOTENCY_RETRY_AFTER_SECONDS: seconds.default(1),

  // Upload sessions (ADR 016). Sizes take bytes or KiB/MiB/GiB/TiB. The declared type and
  // size are hints: they are checked here, then again against the real bytes (Task 8).
  UPLOAD_VIDEO_MAX_SIZE: byteSize.default(20 * GiB),
  UPLOAD_VIDEO_CONTENT_TYPES: contentTypePatterns.default(['video/*']),
  UPLOAD_DOCUMENT_MAX_SIZE: byteSize.default(200 * MiB),
  UPLOAD_DOCUMENT_CONTENT_TYPES: contentTypePatterns.default([
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ]),
  UPLOAD_IMAGE_MAX_SIZE: byteSize.default(50 * MiB),
  UPLOAD_IMAGE_CONTENT_TYPES: contentTypePatterns.default([
    'image/jpeg',
    'image/png',
    'image/webp',
  ]),
  UPLOAD_FILE_MAX_SIZE: byteSize.default(2 * GiB),
  /** An allowlist (ADR 019): anything else, executables included, fails with TYPE_NOT_ALLOWED. */
  UPLOAD_FILE_CONTENT_TYPES: contentTypePatterns.default([
    'application/zip',
    'text/csv',
    'text/plain',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/json',
  ]),
  /** Files up to this size get one presigned PUT; larger ones a multipart upload. */
  UPLOAD_MULTIPART_THRESHOLD: byteSize.default(64 * MiB),
  /** Size of every multipart part except the last (5 MiB – 5 GiB). */
  UPLOAD_PART_SIZE: byteSize.default(64 * MiB),
  /** How long an upload session stays open. Abandoned sessions expire after this. */
  UPLOAD_SESSION_TTL_SECONDS: seconds.default(24 * 60 * 60),
  /** Lifetime of each presigned PUT or part URL; Main asks for fresh ones on demand. */
  UPLOAD_URL_TTL_SECONDS: seconds.max(MAX_PRESIGN_SECONDS).default(60 * 60),
  /**
   * The expiry sweep waits this long past a session's TTL, so a completion racing the TTL
   * on another host (clock drift) never sees its object deleted underneath it.
   */
  UPLOAD_EXPIRY_GRACE_SECONDS: z.coerce
    .number()
    .int()
    .nonnegative()
    .default(300),

  // Object events (ADR 017): a backup trigger for single-PUT uploads. The complete call
  // from Main is the primary trigger, so `none` is a complete, correct setup.
  OBJECT_EVENTS_SOURCE: z.enum(['none', 'cloudflare-queue']).default('none'),
  /** On/off switch for the worker's consumer, independent of the source. */
  OBJECT_EVENTS_CONSUMER_ENABLED: z.stringbool().default(true),
  OBJECT_EVENTS_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(10),
  /** How long a pulled message stays leased to this worker before it is redelivered. */
  OBJECT_EVENTS_VISIBILITY_TIMEOUT_SECONDS: seconds
    .max(12 * 60 * 60)
    .default(60),
  /** Wait between polls when the queue was empty. A full batch re-polls at once. */
  OBJECT_EVENTS_POLL_INTERVAL_MS: positiveMs.default(5000),
  CLOUDFLARE_API_BASE_URL: z
    .url({ protocol: /^https?$/ })
    .default('https://api.cloudflare.com/client/v4'),
  CLOUDFLARE_ACCOUNT_ID: z.string().min(1).optional(),
  CLOUDFLARE_QUEUE_ID: z.string().min(1).optional(),
  /** Needs Queues read + write (dashboard: Account › Queues › Edit). */
  CLOUDFLARE_API_TOKEN: z.string().min(1).optional(),
  /**
   * The queue's own message retention (Cloudflare default: 4 days), mirrored here so the
   * inbox rule below can be checked at startup. Keep it in sync with the queue.
   */
  CLOUDFLARE_QUEUE_MESSAGE_RETENTION_SECONDS: seconds
    .max(14 * 24 * 60 * 60)
    .default(4 * 24 * 60 * 60),

  /**
   * How long processed inbox messages are kept for dedupe. MUST be longer than the
   * queue's message retention, or a late redelivery would no longer be recognised.
   */
  INBOX_RETENTION_DAYS: z.coerce.number().int().positive().default(7),

  // Processing pipelines (ADR 019).
  /** How much of the start of a file is read to detect its type. */
  VALIDATION_HEAD_SIZE: byteSize.default(64 * 1024),
  /** ZIP containers: the largest central directory read, and the most entries accepted. */
  VALIDATION_ZIP_MAX_DIRECTORY_SIZE: byteSize.default(16 * MiB),
  VALIDATION_ZIP_MAX_ENTRIES: z.coerce
    .number()
    .int()
    .positive()
    .default(65_535),
  /** Images with more pixels than this fail with IMAGE_DIMENSIONS_TOO_LARGE. */
  IMAGE_MAX_PIXELS: z.coerce.number().int().positive().default(50_000_000),
  /** Resized WebP copies of images. Off by default. */
  IMAGE_VARIANTS_ENABLED: z.stringbool().default(false),
  /** Variant widths in pixels, comma-separated. Widths above the image's are skipped. */
  IMAGE_VARIANT_WIDTHS: z
    .string()
    .transform((value) =>
      value
        .split(',')
        .map((w) => w.trim())
        .filter(Boolean)
        .map(Number),
    )
    .pipe(
      z
        .array(z.number().int().min(16).max(8192))
        .min(1, 'must list at least one width'),
    )
    .default([320, 640, 1280]),
  IMAGE_VARIANT_QUALITY: z.coerce.number().int().min(1).max(100).default(80),
  /** FFmpeg is installed, never bundled (ADR 019). Default: found on PATH. */
  FFMPEG_PATH: z.string().min(1).default('ffmpeg'),
  FFPROBE_PATH: z.string().min(1).default('ffprobe'),
  /** An encode showing no progress for this long is killed (transient: retried). */
  FFMPEG_STALL_TIMEOUT: duration.default(10 * MINUTE),

  // Video transcoding (ADR 020). The encoding itself is the versioned profile.
  /** The encoding profile new videos get (src/config/encoding-profiles.ts). */
  VIDEO_PROFILE_VERSION: z.coerce.number().int().positive().default(1),
  /** Longer videos fail with DURATION_TOO_LONG. */
  VIDEO_MAX_DURATION: duration.default(6 * HOUR),
  /** Larger sources fail with RESOLUTION_TOO_HIGH (4K; portrait counts the same). */
  VIDEO_MAX_LONG_SIDE: z.coerce.number().int().positive().default(3840),
  VIDEO_MAX_SHORT_SIDE: z.coerce.number().int().positive().default(2160),
  /** Each rendition or audio job's timeout: duration × factor + extra, within min and max. */
  TRANSCODE_TIMEOUT_FACTOR: z.coerce.number().positive().default(2),
  TRANSCODE_TIMEOUT_EXTRA: duration.default(15 * MINUTE),
  TRANSCODE_TIMEOUT_MIN: duration.default(30 * MINUTE),
  TRANSCODE_TIMEOUT_MAX: duration.default(12 * HOUR),
  /** Scratch space for jobs (source downloads, encodes). One per worker; never shared. */
  WORKER_TEMP_DIR: z
    .string()
    .min(1)
    .default(join(tmpdir(), 'light-stream-work')),
  /** A video job starts only with source size × factor + headroom free on WORKER_TEMP_DIR. */
  VIDEO_DISK_SOURCE_FACTOR: z.coerce.number().positive().default(2),
  VIDEO_DISK_HEADROOM: byteSize.default(5 * GiB),
  /** Until then it waits in its queue (no attempt used), re-checking after this delay. */
  VIDEO_DISK_RETRY_DELAY: duration.default(2 * MINUTE),
  /** Waiting longer than this in total fails it with INSUFFICIENT_WORKER_DISK. */
  VIDEO_DISK_MAX_WAIT: duration.default(6 * HOUR),
  /** Progress goes to the database at most this often, and only when it changed. */
  PROGRESS_WRITE_INTERVAL: duration.default(10 * SECOND),

  // Job queue (ADR 018): BullMQ on REDIS_URL. Durations take a unit: ms, s, m, h, d.
  /** Redis key prefix of every queue. Tests use their own. */
  JOB_QUEUE_PREFIX: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, 'must be 1-64 of A-Z a-z 0-9 _ -')
    .default('streaming'),
  /**
   * Longest an enqueue waits for Redis. Past it the caller fails and retries; an enqueue that
   * lands later anyway is harmless (same job id).
   */
  JOB_ENQUEUE_TIMEOUT: duration.default(5 * SECOND),
  /** On/off switch for the worker's job consumers. */
  JOB_CONSUMERS_ENABLED: z.stringbool().default(true),
  /** Attempts per job, the first one included. */
  JOB_VIDEO_ATTEMPTS: attempts.default(3),
  /** Hard limit per attempt: the work is aborted (child processes killed) when it passes. */
  JOB_VIDEO_TIMEOUT: duration.default(2 * HOUR),
  /** Jobs one worker process runs at once. Video: FFmpeg uses every core, so scale out instead. */
  JOB_VIDEO_CONCURRENCY: concurrency.default(1),
  JOB_DOCUMENT_ATTEMPTS: attempts.default(5),
  JOB_DOCUMENT_TIMEOUT: duration.default(10 * MINUTE),
  JOB_DOCUMENT_CONCURRENCY: concurrency.default(4),
  JOB_IMAGE_ATTEMPTS: attempts.default(5),
  JOB_IMAGE_TIMEOUT: duration.default(10 * MINUTE),
  JOB_IMAGE_CONCURRENCY: concurrency.default(4),
  JOB_MAINTENANCE_ATTEMPTS: attempts.default(3),
  JOB_MAINTENANCE_TIMEOUT: duration.default(15 * MINUTE),
  JOB_MAINTENANCE_CONCURRENCY: concurrency.default(1),
  /** Delay before the first retry; it doubles with each further retry, up to JOB_BACKOFF_MAX. */
  JOB_BACKOFF_BASE: duration.default(30 * SECOND),
  JOB_BACKOFF_MAX: duration.default(30 * MINUTE),
  /** Each delay varies by up to this fraction either way (0.2 = ±20 %), never above the max. */
  JOB_BACKOFF_JITTER: z.coerce.number().min(0).max(1).default(0.2),
  /** How long finished jobs stay in Redis for inspection. The database keeps the history. */
  JOB_KEEP_COMPLETED: duration.default(DAY),
  JOB_KEEP_FAILED: duration.default(14 * DAY),
  /**
   * A running job's lock, renewed while its worker lives. When a worker dies, its jobs are
   * taken over once the lock expires (found by the stalled check, every interval).
   */
  JOB_LOCK_DURATION: duration.default(30 * SECOND),
  JOB_STALLED_CHECK_INTERVAL: duration.default(30 * SECOND),
  /**
   * How many times a job may be taken over from a dead worker. One more interruption fails
   * it for good (PROCESSING_INTERRUPTED), so a job that crashes its worker can't loop.
   */
  JOB_MAX_STALLED_COUNT: z.coerce.number().int().min(0).max(10).default(1),
  /** After a timeout, how long the work has to stop before the attempt is given up anyway. */
  JOB_ABORT_GRACE: duration.default(30 * SECOND),
  /**
   * On shutdown, how long running jobs may finish. The rest are stopped and put back in
   * their queue without using an attempt.
   */
  JOB_SHUTDOWN_GRACE: duration.default(20 * SECOND),
});

/**
 * Every environment variable, with the checks that span several of them. A missing or
 * malformed required value stops the process before it serves anything.
 */
export const envSchema = envShape
  .superRefine((env, ctx) => {
    if (env.OBJECT_EVENTS_SOURCE !== 'cloudflare-queue') return;
    for (const key of [
      'CLOUDFLARE_ACCOUNT_ID',
      'CLOUDFLARE_QUEUE_ID',
      'CLOUDFLARE_API_TOKEN',
    ] as const) {
      if (!env[key]) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'is required when OBJECT_EVENTS_SOURCE=cloudflare-queue',
        });
      }
    }
    const inboxSeconds = env.INBOX_RETENTION_DAYS * 24 * 60 * 60;
    if (inboxSeconds <= env.CLOUDFLARE_QUEUE_MESSAGE_RETENTION_SECONDS) {
      ctx.addIssue({
        code: 'custom',
        path: ['INBOX_RETENTION_DAYS'],
        message:
          'must be longer than the queue message retention (CLOUDFLARE_QUEUE_MESSAGE_RETENTION_SECONDS), so a redelivered message is still deduplicated',
      });
    }
  })
  .superRefine((env, ctx) => {
    if (
      env.UPLOAD_PART_SIZE < MIN_PART_SIZE ||
      env.UPLOAD_PART_SIZE > MAX_PART_SIZE
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['UPLOAD_PART_SIZE'],
        message: 'must be between 5 MiB and 5 GiB (S3 multipart limits)',
      });
    }
    if (env.UPLOAD_MULTIPART_THRESHOLD > MAX_SINGLE_PUT) {
      ctx.addIssue({
        code: 'custom',
        path: ['UPLOAD_MULTIPART_THRESHOLD'],
        message: 'must be at most 5 GiB (the largest single PUT S3 accepts)',
      });
    }
    // Documents, images and files are published with one server-side copy (ADR 019).
    for (const type of ['DOCUMENT', 'IMAGE', 'FILE'] as const) {
      if (env[`UPLOAD_${type}_MAX_SIZE`] > MAX_SINGLE_COPY) {
        ctx.addIssue({
          code: 'custom',
          path: [`UPLOAD_${type}_MAX_SIZE`],
          message:
            'must be at most 5 GiB (the largest object one CopyObject copies)',
        });
      }
    }
    for (const type of ASSET_TYPE_PREFIXES) {
      const max = env[`UPLOAD_${type}_MAX_SIZE`];
      if (max > env.UPLOAD_PART_SIZE * MAX_PARTS) {
        ctx.addIssue({
          code: 'custom',
          path: [`UPLOAD_${type}_MAX_SIZE`],
          message: `needs more than ${MAX_PARTS} parts of UPLOAD_PART_SIZE; raise the part size`,
        });
      }
    }
  })
  .superRefine((env, ctx) => {
    if (env.JOB_BACKOFF_BASE > env.JOB_BACKOFF_MAX) {
      ctx.addIssue({
        code: 'custom',
        path: ['JOB_BACKOFF_BASE'],
        message: 'must not be longer than JOB_BACKOFF_MAX',
      });
    }
    if (env.TRANSCODE_TIMEOUT_MIN > env.TRANSCODE_TIMEOUT_MAX) {
      ctx.addIssue({
        code: 'custom',
        path: ['TRANSCODE_TIMEOUT_MIN'],
        message: 'must not be longer than TRANSCODE_TIMEOUT_MAX',
      });
    }
    if (!(env.VIDEO_PROFILE_VERSION in ENCODING_PROFILES)) {
      ctx.addIssue({
        code: 'custom',
        path: ['VIDEO_PROFILE_VERSION'],
        message: `must be one of the defined profiles: ${Object.keys(ENCODING_PROFILES).join(', ')}`,
      });
    }
  })
  .superRefine((env, ctx) => {
    const hasKid = env.SERVICE_AUTH_PREVIOUS_KID !== undefined;
    const hasKey = env.SERVICE_AUTH_PREVIOUS_PUBLIC_KEY !== undefined;
    if (hasKid !== hasKey) {
      ctx.addIssue({
        code: 'custom',
        path: [
          hasKid
            ? 'SERVICE_AUTH_PREVIOUS_PUBLIC_KEY'
            : 'SERVICE_AUTH_PREVIOUS_KID',
        ],
        message:
          'SERVICE_AUTH_PREVIOUS_KID and SERVICE_AUTH_PREVIOUS_PUBLIC_KEY go together',
      });
    }
    if (
      hasKid &&
      env.SERVICE_AUTH_PREVIOUS_KID === env.SERVICE_AUTH_CURRENT_KID
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['SERVICE_AUTH_PREVIOUS_KID'],
        message: 'must differ from SERVICE_AUTH_CURRENT_KID',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;
