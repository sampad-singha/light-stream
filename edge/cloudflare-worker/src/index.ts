import { readConfig, type Config, type Env } from './config.js';
import { DenyList } from './deny-list.js';
import { attachmentDisposition, corsHeaders, preflight } from './headers.js';
import { parseRoute, type Route } from './routes.js';
import { importKeys, verifyToken } from './token.js';

/**
 * The delivery edge verifier (ADR 023): checks the token in the path, then serves the object
 * from the edge cache or, on a miss, from the private R2 bucket. Streaming is never on this
 * path.
 *
 * Order: route → token → deny list → cache → R2 → per-request headers (CORS,
 * Content-Disposition, browser Cache-Control), which never enter the cache.
 */
export default {
  fetch(request, env, ctx): Promise<Response> {
    return handle(request, env, ctx, Date.now());
  },
} satisfies ExportedHandler<Env>;

/** Edge cache: every delivered object is immutable (ADR 012). */
const EDGE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const ALLOW = 'GET, HEAD, OPTIONS';

let keyCache:
  { source: string; keys: Promise<Map<string, CryptoKey>> } | undefined;
let denyListCache:
  { kv: KVNamespace; seconds: number; list: DenyList } | undefined;

/** The handler, with the time passed in (tests move it). */
export async function handle(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  nowMs: number,
): Promise<Response> {
  let config: Config;
  try {
    config = readConfig(env);
  } catch (error) {
    console.error('Edge verifier misconfigured:', error);
    return problem(500, 'misconfigured', request, null);
  }
  const origin = request.headers.get('Origin');
  const cors = corsHeaders(origin, config.allowedOrigins);
  const url = new URL(request.url);
  const route = parseRoute(url.pathname);

  if (request.method === 'OPTIONS') {
    return route
      ? preflight(origin, config.allowedOrigins)
      : problem(404, 'not_found', request, cors);
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return problem(405, 'method_not_allowed', request, cors, { Allow: ALLOW });
  }
  if (!route) return problem(404, 'not_found', request, cors);

  const verdict = await verifyToken(
    route.token,
    {
      scope: route.scope,
      assetId: route.assetId,
      ...(route.profileVersion === undefined
        ? {}
        : { profileVersion: route.profileVersion }),
    },
    {
      keys: await keysFor(config),
      nowSeconds: Math.floor(nowMs / 1000),
      clockSkewSeconds: config.clockSkewSeconds,
      maxLifetimeSeconds: config.maxTokenLifetimeSeconds,
    },
  );
  if (!verdict.ok) return problem(403, verdict.reason, request, cors);
  if (await denyListFor(env, config).isBlocked(route.assetId, nowMs)) {
    return problem(403, 'blocked', request, cors);
  }

  const cacheKey = new Request(new URL(route.cacheKey, url).toString());
  const range = request.headers.get('Range');
  const cache = caches.default;

  // Range requests go to R2 directly (it reads just the range); full reads use the cache.
  if (request.method === 'GET' && range) {
    return serveRange(request, env, route, range, config, cors);
  }

  const cached = await cache.match(cacheKey);
  if (cached) return finish(request, cached, route, config, cors, 'HIT');

  if (request.method === 'HEAD') {
    const head = await env.OUTPUTS.head(route.objectKey);
    if (!head) return problem(404, 'not_found', request, cors);
    return finish(
      request,
      objectResponse(head, null),
      route,
      config,
      cors,
      'MISS',
    );
  }

  const object = await env.OUTPUTS.get(route.objectKey);
  if (!object) return problem(404, 'not_found', request, cors);
  const response = objectResponse(object, object.body);
  if (object.size <= config.cacheMaxObjectBytes && !refused(route, response)) {
    const [forClient, forCache] = response.body!.tee();
    ctx.waitUntil(
      cache
        .put(cacheKey, new Response(forCache, response))
        .catch((error: unknown) =>
          console.error('Edge cache put failed:', error),
        ),
    );
    return finish(
      request,
      new Response(forClient, response),
      route,
      config,
      cors,
      'MISS',
    );
  }
  return finish(request, response, route, config, cors, 'MISS');
}

/** What is stored in the edge cache: the object, its type and validators. Nothing per request. */
function objectResponse(
  object: R2Object,
  body: ReadableStream | null,
): Response {
  const headers = new Headers({
    'Content-Type':
      object.httpMetadata?.contentType ?? 'application/octet-stream',
    'Content-Length': String(object.size),
    ETag: object.httpEtag,
    'Last-Modified': object.uploaded.toUTCString(),
    'Cache-Control': EDGE_CACHE_CONTROL,
    'Accept-Ranges': 'bytes',
  });
  return new Response(body, { status: 200, headers });
}

/** `view` of the delivered file is only for images (never a PDF or ZIP inline). */
function refused(route: Route, response: Response): boolean {
  return (
    route.imageOnly === true &&
    !(response.headers.get('Content-Type') ?? '').startsWith('image/')
  );
}

async function serveRange(
  request: Request,
  env: Env,
  route: Route,
  header: string,
  config: Config,
  cors: Record<string, string>,
): Promise<Response> {
  const range = parseRange(header);
  if (!range) {
    // Unparseable or several ranges: ignore the header and send the whole object.
    const whole = await env.OUTPUTS.get(route.objectKey);
    if (!whole) return problem(404, 'not_found', request, cors);
    return finish(
      request,
      objectResponse(whole, whole.body),
      route,
      config,
      cors,
      'BYPASS',
    );
  }
  const head = await env.OUTPUTS.head(route.objectKey);
  if (!head) return problem(404, 'not_found', request, cors);
  const size = head.size;
  const offset =
    'suffix' in range ? Math.max(0, size - range.suffix) : range.offset;
  const end =
    'suffix' in range ? size - 1 : Math.min(range.end ?? size - 1, size - 1);
  if (size === 0 || offset >= size || end < offset) {
    return problem(416, 'range_not_satisfiable', request, cors, {
      'Content-Range': `bytes */${size}`,
    });
  }
  const object = await env.OUTPUTS.get(route.objectKey, {
    range: { offset, length: end - offset + 1 },
  });
  if (!object || !('body' in object))
    return problem(404, 'not_found', request, cors);
  const response = objectResponse(object, object.body);
  const headers = new Headers(response.headers);
  headers.set('Content-Length', String(end - offset + 1));
  headers.set('Content-Range', `bytes ${offset}-${end}/${size}`);
  return finish(
    request,
    new Response(object.body, { status: 206, headers }),
    route,
    config,
    cors,
    'BYPASS',
  );
}

type ByteRange = { offset: number; end?: number } | { suffix: number };

/** One `bytes=` range (RFC 9110 §14.1.2); `null` for anything else. */
export function parseRange(header: string): ByteRange | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, start, end] = match;
  if (start === '' && end === '') return null;
  if (start === '') return { suffix: Number(end) };
  const offset = Number(start);
  if (end === '') return { offset };
  const last = Number(end);
  return last < offset ? null : { offset, end: last };
}

/**
 * Adds what depends on this request, after the cache: browser Cache-Control, CORS,
 * Content-Disposition, the cache status; answers 304 to a matching If-None-Match.
 */
function finish(
  request: Request,
  response: Response,
  route: Route,
  config: Config,
  cors: Record<string, string>,
  cacheStatus: 'HIT' | 'MISS' | 'BYPASS',
): Response {
  if (refused(route, response)) {
    void response.body?.cancel();
    return problem(403, 'not_viewable', request, cors);
  }
  const headers = new Headers(response.headers);
  headers.set(
    'Cache-Control',
    `private, max-age=${config.browserMaxAgeSeconds}`,
  );
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Edge-Cache', cacheStatus);
  for (const [name, value] of Object.entries(cors)) headers.set(name, value);
  headers.set(
    'Content-Disposition',
    route.scope === 'download'
      ? attachmentDisposition(route.fileName ?? 'download')
      : 'inline',
  );

  const etag = headers.get('ETag');
  const ifNoneMatch = request.headers.get('If-None-Match');
  if (
    etag &&
    ifNoneMatch &&
    ifNoneMatch.split(',').some((t) => t.trim() === etag)
  ) {
    void response.body?.cancel();
    headers.delete('Content-Length');
    return new Response(null, { status: 304, headers });
  }
  if (request.method === 'HEAD') {
    void response.body?.cancel();
    return new Response(null, { status: response.status, headers });
  }
  return new Response(response.body, { status: response.status, headers });
}

function problem(
  status: number,
  error: string,
  request: Request,
  cors: Record<string, string> | null,
  extra: Record<string, string> = {},
): Response {
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(cors ?? {}),
    ...extra,
  };
  return new Response(
    request.method === 'HEAD' ? null : JSON.stringify({ error }),
    { status, headers },
  );
}

function keysFor(config: Config): Promise<Map<string, CryptoKey>> {
  const source = JSON.stringify(config.secrets);
  if (keyCache?.source !== source) {
    keyCache = { source, keys: importKeys(config.secrets) };
  }
  return keyCache.keys;
}

function denyListFor(env: Env, config: Config): DenyList {
  if (
    denyListCache?.kv !== env.DENY_LIST ||
    denyListCache.seconds !== config.denyListCacheSeconds
  ) {
    denyListCache = {
      kv: env.DENY_LIST,
      seconds: config.denyListCacheSeconds,
      list: new DenyList(env.DENY_LIST, config.denyListCacheSeconds),
    };
  }
  return denyListCache.list;
}
