import { generateKeyPairSync } from 'node:crypto';
import { RequestContext } from '../request-context/request-context.js';
import { ActiveTrace } from '../telemetry/active-trace.js';
import { ContextAwareLogger } from './context-aware-logger.js';
import { REDACTED } from './redact.js';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN_ID = '00f067aa0ba902b7';
const SERVICE = {
  name: 'streaming-worker',
  version: '1.2.3',
  environment: 'staging',
};
const CONFIGURED_SECRET = 'whsec-configured-value-1234567890';

/** Runs `log` and returns every line the logger wrote, parsed (JSON) or raw (pretty). */
function capture(log: () => void): string[] {
  const lines: string[] = [];
  const write = (chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  };
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(write);
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(write);
  try {
    log();
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
  return lines;
}

function jsonLogger() {
  return new ContextAwareLogger({
    json: true,
    service: SERVICE,
    secretValues: [CONFIGURED_SECRET],
  });
}

describe('ContextAwareLogger', () => {
  afterEach(() => ActiveTrace.register(() => undefined));

  describe('JSON fields (ADR 026 §3)', () => {
    it('carries the service, the trace and the request context on every line', () => {
      ActiveTrace.register(() => ({ traceId: TRACE_ID, spanId: SPAN_ID }));
      const logger = jsonLogger();

      const [line] = capture(() =>
        RequestContext.run(
          {
            correlationId: 'main-req-42',
            assetId: 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW',
            jobId: 'job_01JDQ8Z5K3M4N5P6Q7R8S9T0VW',
          },
          () => logger.log('Job started', 'JobWorker:document'),
        ),
      );

      expect(JSON.parse(line!)).toMatchObject({
        level: 'log',
        message: 'Job started',
        context: 'JobWorker:document',
        trace_id: TRACE_ID,
        span_id: SPAN_ID,
        'service.name': 'streaming-worker',
        'service.version': '1.2.3',
        'deployment.environment': 'staging',
        correlationId: 'main-req-42',
        assetId: 'ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW',
        jobId: 'job_01JDQ8Z5K3M4N5P6Q7R8S9T0VW',
      });
    });

    it('leaves out what is not known outside a request and a span', () => {
      const [line] = capture(() => jsonLogger().log('Booting', 'Bootstrap'));

      const parsed = JSON.parse(line!) as Record<string, unknown>;
      expect(parsed['service.name']).toBe('streaming-worker');
      for (const key of [
        'trace_id',
        'span_id',
        'correlationId',
        'assetId',
        'jobId',
      ]) {
        expect(parsed).not.toHaveProperty(key);
      }
    });
  });

  describe('redaction: a secret never reaches a log line', () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const presigned =
      'https://acc.r2.cloudflarestorage.com/originals/video/ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW/source?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAEXAMPLE%2F20261205&X-Amz-Signature=0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
    const deliveryToken =
      'v1.eyJhIjoiYXN0XzAxSkRROFo1SzNNNE41UDZRN1I4UzlUMFZXIiwiZSI6MTc2NDk0MDAwMH0.dGhpc2lzYXNpZ25hdHVyZXRoYXRpc2xvbmdlbm91Z2g';
    const jwt =
      'eyJhbGciOiJFZERTQSIsImtpZCI6ImsxIn0.eyJpc3MiOiJjb3Vyc2UtYWNhZGVteS1tYWluIn0.c2lnbmF0dXJlc2lnbmF0dXJlc2lnbmF0dXJl';
    const signature =
      'v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd';

    const cases: [string, string, string][] = [
      [
        'a presigned URL’s query string',
        `Uploading to ${presigned}`,
        'X-Amz-Signature',
      ],
      [
        'a delivery token in an edge path',
        `GET https://media.example.com/play/ast_01JDQ8Z5K3M4N5P6Q7R8S9T0VW/v1/${deliveryToken}/master.m3u8`,
        deliveryToken,
      ],
      [
        'an Authorization header',
        `Request failed; authorization: Bearer ${jwt}`,
        jwt,
      ],
      ['a bare bearer token', `retrying with Bearer ${jwt}`, jwt],
      [
        'a webhook signature',
        `x-streaming-signature: ${signature} was rejected`,
        signature.slice(3),
      ],
      ['a private key', `Loaded key ${pem}`, 'PRIVATE KEY-----\n'],
      [
        'a configured secret',
        `secret is ${CONFIGURED_SECRET}`,
        CONFIGURED_SECRET,
      ],
      [
        'a password in a connection URL',
        'connect postgres://app:s3cr3t-pass@db:5432/streaming failed',
        's3cr3t-pass',
      ],
      [
        'a secret-named key=value',
        'env WEBHOOK_SIGNING_SECRET=abcdef0123456789',
        'abcdef0123456789',
      ],
    ];

    it.each(cases)('in JSON: %s', (_case, message, secret) => {
      const [line] = capture(() => jsonLogger().error(message, 'Test'));

      expect(line).not.toContain(secret);
      expect(line).toContain(REDACTED);
      // Still one valid JSON line.
      expect(() => JSON.parse(line!)).not.toThrow();
    });

    it.each(cases)('in pretty text: %s', (_case, message, secret) => {
      const logger = new ContextAwareLogger({
        json: false,
        colors: false,
        secretValues: [CONFIGURED_SECRET],
      });
      const lines = capture(() => logger.warn(message, 'Test'));

      expect(lines.join('')).not.toContain(secret);
      expect(lines.join('')).toContain(REDACTED);
    });

    it('masks secret properties of logged objects, and error messages and stacks', () => {
      const lines = capture(() => {
        const logger = jsonLogger();
        logger.log({
          url: presigned,
          headers: { authorization: `Bearer ${jwt}` },
        });
        logger.error(new Error(`upload to ${presigned} failed`));
      });
      const all = lines.join('\n');

      expect(all).not.toContain('X-Amz-Signature');
      expect(all).not.toContain(jwt);
      for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
    });

    it('keeps ordinary text, ids and error codes as they are', () => {
      const message =
        'Job job_01JDQ8Z5K3M4N5P6Q7R8S9T0VW failed with SERVICE_TOKEN_EXPIRED: token expired at https://main.example.com/webhooks/streaming';
      const [line] = capture(() => jsonLogger().warn(message, 'Test'));

      expect(JSON.parse(line!).message).toBe(message);
    });
  });
});
