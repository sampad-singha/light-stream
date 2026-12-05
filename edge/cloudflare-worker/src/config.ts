/** The Worker's bindings, vars and secrets (wrangler.jsonc; docs/delivery.md). */
export interface Env {
  /** The outputs bucket, private: read only through this binding. */
  OUTPUTS: R2Bucket;
  /** Blocked assets (`asset:{assetId}`), written by Streaming. */
  DENY_LIST: KVNamespace;
  /** Secret: JSON map of key id → secret, the current key and the previous one. */
  DELIVERY_KEYS: string;
  /** Comma-separated LMS front-end origins allowed to read responses (CORS). */
  ALLOWED_ORIGINS?: string;
  BROWSER_MAX_AGE_SECONDS?: string;
  CLOCK_SKEW_SECONDS?: string;
  MAX_TOKEN_LIFETIME_SECONDS?: string;
  DENY_LIST_CACHE_SECONDS?: string;
  /** Objects larger than this are served but not put in the edge cache. */
  CACHE_MAX_OBJECT_BYTES?: string;
}

export interface Config {
  secrets: Record<string, string>;
  allowedOrigins: Set<string>;
  browserMaxAgeSeconds: number;
  clockSkewSeconds: number;
  maxTokenLifetimeSeconds: number;
  denyListCacheSeconds: number;
  cacheMaxObjectBytes: number;
}

/** Reads and checks the configuration; throws (500, fail closed) when it is unusable. */
export function readConfig(env: Env): Config {
  let secrets: unknown;
  try {
    secrets = JSON.parse(env.DELIVERY_KEYS);
  } catch {
    throw new Error('DELIVERY_KEYS is not JSON');
  }
  if (
    typeof secrets !== 'object' ||
    secrets === null ||
    Array.isArray(secrets) ||
    Object.keys(secrets).length === 0 ||
    Object.values(secrets).some((s) => typeof s !== 'string' || s.length < 32)
  ) {
    throw new Error(
      'DELIVERY_KEYS must map key ids to secrets of at least 32 characters',
    );
  }
  return {
    secrets: secrets as Record<string, string>,
    allowedOrigins: new Set(
      (env.ALLOWED_ORIGINS ?? '')
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    ),
    browserMaxAgeSeconds: whole(env.BROWSER_MAX_AGE_SECONDS, 600),
    clockSkewSeconds: whole(env.CLOCK_SKEW_SECONDS, 60),
    maxTokenLifetimeSeconds: whole(env.MAX_TOKEN_LIFETIME_SECONDS, 86_400),
    denyListCacheSeconds: whole(env.DENY_LIST_CACHE_SECONDS, 60),
    cacheMaxObjectBytes: whole(env.CACHE_MAX_OBJECT_BYTES, 500 * 1024 * 1024),
  };
}

function whole(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`Not a whole number: ${value}`);
  }
  return n;
}
