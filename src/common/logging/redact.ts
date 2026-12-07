/**
 * Log redaction (ADR 026 §3). Every log line passes through `redactText`, in both formats:
 * secrets inside strings (a URL with its signature, a token in a path, a header in an error
 * message) are masked by pattern, and the configured secret values by value. Property names
 * that hold secrets are masked by the logger's own `redact` option (`SECRET_PROPERTY_NAMES`).
 *
 * The replacement never contains a quote or a backslash, and no pattern consumes one, so a
 * serialized JSON line stays valid.
 */
export const REDACTED = '[REDACTED]';

/** Property names masked wherever they appear in a logged object (case-insensitive). */
export const SECRET_PROPERTY_NAMES = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'password',
  'secret',
  'token',
  'accessToken',
  'apiToken',
  'apiKey',
  'accessKeyId',
  'secretAccessKey',
  'privateKey',
  'signature',
  'x-streaming-signature',
  'x-api-key',
];

/** Characters a secret value may consist of: never whitespace, a quote, `\` or a delimiter. */
const VALUE = String.raw`[^\s"'\\&;,<>)}\]]+`;
const SECRET_KEY = String.raw`[\w.-]*(?:secret|password|passwd|token|api[_-]?key|access[_-]?key|private[_-]?key|signature|credential)[\w.-]*`;

const RULES: readonly (readonly [RegExp, string])[] = [
  // PEM private keys (ours: service-auth, generated in .keys/), even inside a JSON string.
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    `${REDACTED} PRIVATE KEY`,
  ],
  // Credentials in a connection URL: scheme://user:password@host.
  [
    new RegExp(
      String.raw`\b([a-z][a-z0-9+.-]*://[^\s:/@"'\\]+):[^\s@/"'\\]+@`,
      'gi',
    ),
    `$1:${REDACTED}@`,
  ],
  // Query strings: presigned URLs carry their signature and credentials there (ADR 016).
  [
    new RegExp(String.raw`\b(https?://[^\s?#"'\\<>]+)\?[^\s#"'\\<>]*`, 'gi'),
    `$1?${REDACTED}`,
  ],
  // Authorization header values, wherever they were copied.
  [
    new RegExp(String.raw`\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}`, 'gi'),
    `$1 ${REDACTED}`,
  ],
  // Header lines in error messages or dumps.
  [
    new RegExp(
      String.raw`\b(authorization|proxy-authorization|cookie|set-cookie|x-streaming-signature|x-api-key)(\s*[:=]\s*)[^\r\n"\\]+`,
      'gi',
    ),
    `$1$2${REDACTED}`,
  ],
  // Delivery tokens (ADR 023): v1.<claims>.<signature>, also as an edge URL path segment.
  // Before JWTs: a token's claims part starts with `eyJ` too.
  [/\bv1\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, REDACTED],
  // JWTs (service tokens).
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, REDACTED],
  // Webhook signatures (ADR 022): v1=<hex>.
  [/\bv1=[0-9a-f]{16,}/gi, `v1=${REDACTED}`],
  // key=value with a secret-looking key (env dumps, form bodies).
  [new RegExp(String.raw`\b(${SECRET_KEY})=${VALUE}`, 'gi'), `$1=${REDACTED}`],
  // "key": "value" with a secret-looking key, in JSON copied into a message.
  [
    new RegExp(String.raw`("${SECRET_KEY}"\s*:\s*")[^"\\]*(")`, 'gi'),
    `$1${REDACTED}$2`,
  ],
];

export interface Redactor {
  text(value: string): string;
  /** Redacts every string in plain objects and arrays (a copy; other values as they are). */
  deep<T>(value: T): T;
}

/** Shortest configured secret value masked by value: shorter ones would mask ordinary words. */
const MIN_SECRET_LENGTH = 8;

export function createRedactor(secretValues: readonly string[] = []): Redactor {
  const secrets = [...new Set(secretValues)]
    .filter((s) => s.length >= MIN_SECRET_LENGTH)
    // Longest first, so a secret that contains another is masked whole.
    .sort((a, b) => b.length - a.length);

  const text = (value: string): string => {
    let out = value;
    for (const secret of secrets) {
      if (out.includes(secret)) out = out.split(secret).join(REDACTED);
    }
    for (const [pattern, replacement] of RULES) {
      out = out.replace(pattern, replacement);
    }
    return out;
  };

  const deep = (value: unknown, depth: number): unknown => {
    if (typeof value === 'string') return text(value);
    if (depth > 8 || value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((v) => deep(v, depth + 1));
    const proto = Object.getPrototypeOf(value) as unknown;
    if (proto !== Object.prototype && proto !== null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, deep(v, depth + 1)]),
    );
  };

  return { text, deep: <T>(value: T) => deep(value, 0) as T };
}

/** Env variables whose values are secrets, masked by value wherever they appear. */
export function secretValuesFromEnv(
  env: Readonly<Record<string, unknown>>,
): string[] {
  return Object.entries(env)
    .filter(
      ([key, value]) =>
        typeof value === 'string' &&
        /(SECRET|PASSWORD|TOKEN|PRIVATE_KEY|ACCESS_KEY)/.test(key) &&
        !/(_KEY_ID|_KID|PUBLIC_KEY|_TTL|_AFTER|_LIFETIME|_MAX|_MIN)$/.test(key),
    )
    .map(([, value]) => value as string);
}
