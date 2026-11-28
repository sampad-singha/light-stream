import { z } from 'zod';

const port = z.coerce.number().int().min(1).max(65_535);
const positiveMs = z.coerce.number().int().positive();
/** S3 bucket naming rules (also accepted by R2 and MinIO). */
const bucketName = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
    'must be a valid S3 bucket name',
  );

/**
 * Every environment variable the service reads, validated at startup.
 * A missing or malformed required value stops the process before it serves anything.
 */
export const envSchema = z.object({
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
});

export type Env = z.infer<typeof envSchema>;
