import { once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import {
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import {
  handleDelivery,
  problem,
  readEdgeConfig,
  type DeliveryServices,
  type DeliveryStorage,
  type EdgeConfig,
  type EdgeVars,
} from '../shared/src/index.js';

/**
 * A thin Node edge (ADR 027 §2): the Cloudflare Worker's rules (edge/shared, the same code)
 * in front of an S3-compatible outputs bucket (MinIO locally), with no edge cache and an
 * in-memory deny list. For the E2E suite and local playback; never deployed.
 */
export interface EdgeStubOptions {
  /** Default 127.0.0.1 and a free port. */
  host?: string;
  port?: number;
  /** The Worker's vars and secrets (DELIVERY_KEYS, CLOCK_SKEW_SECONDS, …). */
  vars: EdgeVars;
  storage: {
    endpoint?: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle: boolean;
    /** The outputs bucket. */
    bucket: string;
  };
  /** The clock in milliseconds (tests). */
  now?: () => number;
}

/** One answered request, for tests: the path without its token. */
export interface EdgeStubRequest {
  method: string;
  path: string;
  status: number;
  error?: string;
}

export interface EdgeStub {
  readonly url: string;
  readonly requests: EdgeStubRequest[];
  /** Assets the deny list refuses (Streaming's EDGE_DENY_LIST=none writes nothing here). */
  readonly blocked: Set<string>;
  close(): Promise<void>;
}

export async function startEdgeStub(
  options: EdgeStubOptions,
): Promise<EdgeStub> {
  const s3 = new S3Client({
    endpoint: options.storage.endpoint,
    region: options.storage.region,
    forcePathStyle: options.storage.forcePathStyle,
    credentials: {
      accessKeyId: options.storage.accessKeyId,
      secretAccessKey: options.storage.secretAccessKey,
    },
  });
  const now = options.now ?? Date.now;
  const requests: EdgeStubRequest[] = [];
  const blocked = new Set<string>();

  const server = createServer((req, res) => {
    void serve(req, res).catch((error: unknown) => {
      console.error('Edge stub failed:', error);
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
  });

  async function serve(req: IncomingMessage, res: ServerResponse) {
    const request = toRequest(req);
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    let response: Response;
    let config: EdgeConfig | undefined;
    try {
      config = readEdgeConfig(options.vars);
    } catch (error) {
      console.error('Edge stub misconfigured:', error);
    }
    if (config) {
      const services: DeliveryServices = {
        storage: s3Storage(s3, options.storage.bucket, abort.signal),
        blocklist: {
          isBlocked: (assetId) => Promise.resolve(blocked.has(assetId)),
        },
        waitUntil: () => undefined,
        logError: (message, error) => console.error(message, error),
      };
      try {
        response = await handleDelivery(request, config, services, now());
      } catch (error) {
        if (abort.signal.aborted) return;
        throw error;
      }
    } else {
      response = problem(500, 'misconfigured', request, null);
    }
    requests.push({
      method: req.method ?? 'GET',
      path: withoutToken(new URL(request.url).pathname),
      status: response.status,
      ...(response.status >= 400 && request.method !== 'HEAD'
        ? { error: await errorOf(response) }
        : {}),
    });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) {
      res.end();
      return;
    }
    const body = Readable.fromWeb(
      response.body as import('node:stream/web').ReadableStream,
    );
    body.on('error', () => res.destroy());
    body.pipe(res);
  }

  server.listen(options.port ?? 0, options.host ?? '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const host =
    options.host && options.host !== '0.0.0.0' ? options.host : '127.0.0.1';

  return {
    url: `http://${host}:${port}`,
    requests,
    blocked,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      s3.destroy();
    },
  };
}

function s3Storage(
  s3: S3Client,
  bucket: string,
  signal: AbortSignal,
): DeliveryStorage {
  return {
    async head(key) {
      try {
        const head = await s3.send(
          new HeadObjectCommand({ Bucket: bucket, Key: key }),
          { abortSignal: signal },
        );
        return {
          size: head.ContentLength ?? 0,
          contentType: head.ContentType,
          etag: head.ETag ?? '""',
          uploaded: head.LastModified ?? new Date(0),
        };
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async get(key, range) {
      try {
        const object = await s3.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: key,
            ...(range
              ? {
                  Range: `bytes=${range.offset}-${range.offset + range.length - 1}`,
                }
              : {}),
          }),
          { abortSignal: signal },
        );
        if (!object.Body) return null;
        const size = range
          ? Number(/\/(\d+)$/.exec(object.ContentRange ?? '')?.[1] ?? 0)
          : (object.ContentLength ?? 0);
        return {
          size,
          contentType: object.ContentType,
          etag: object.ETag ?? '""',
          uploaded: object.LastModified ?? new Date(0),
          body: object.Body.transformToWebStream() as ReadableStream<Uint8Array>,
        };
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
  };
}

function missing(error: unknown): boolean {
  return (
    error instanceof S3ServiceException &&
    (error.name === 'NoSuchKey' ||
      error.name === 'NotFound' ||
      error.$metadata.httpStatusCode === 404)
  );
}

/** The Node request as a fetch `Request` (GET, HEAD and OPTIONS have no body). */
function toRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
  }
  return new Request(
    `http://${req.headers.host ?? 'edge.local'}${req.url ?? '/'}`,
    {
      method: req.method ?? 'GET',
      headers,
    },
  );
}

/** `/play/{asset}/v1/{token}/…` → `/play/{asset}/v1/…`: tokens never go into the log. */
function withoutToken(path: string): string {
  return path.replace(/\/v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?=\/|$)/, '');
}

async function errorOf(response: Response): Promise<string | undefined> {
  try {
    const { error } = (await response.clone().json()) as { error?: string };
    return error;
  } catch {
    return undefined;
  }
}
