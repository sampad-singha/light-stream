import { z } from 'zod';
import { byteSize } from './byte-size.js';

const port = z.coerce.number().int().min(1).max(65_535);
const positiveMs = z.coerce.number().int().positive();
const seconds = z.coerce.number().int().positive();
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
const MAX_PARTS = 10_000;
const MAX_PRESIGN_SECONDS = 7 * 24 * 60 * 60;
const ASSET_TYPE_PREFIXES = ['VIDEO', 'DOCUMENT', 'IMAGE', 'FILE'] as const;

/**
 * Every environment variable the service reads, validated at startup.
 * A missing or malformed required value stops the process before it serves anything.
 */
export const envSchema = z
  .object({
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
    UPLOAD_FILE_CONTENT_TYPES: contentTypePatterns.default(['*/*']),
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
