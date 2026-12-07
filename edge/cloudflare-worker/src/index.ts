import {
  handleDelivery,
  problem,
  type DeliveryCache,
  type DeliveryServices,
  type DeliveryStorage,
  type StoredObject,
} from '../../shared/src/handler.js';
import { readConfig, type Config, type Env } from './config.js';
import { DenyList } from './deny-list.js';

export { parseRange } from '../../shared/src/handler.js';

/**
 * The delivery edge verifier (ADR 023) on Cloudflare: checks the token in the path, then
 * serves the object from the edge cache or, on a miss, from the private R2 bucket. Streaming
 * is never on this path. The rules themselves are in edge/shared (also used by the Node edge
 * stub of the E2E suite); this file plugs in R2, the Cache API and the KV deny list.
 */
export default {
  fetch(request, env, ctx): Promise<Response> {
    return handle(request, env, ctx, Date.now());
  },
} satisfies ExportedHandler<Env>;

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
  const services: DeliveryServices = {
    storage: r2Storage(env.OUTPUTS),
    cache: edgeCache(caches.default),
    blocklist: denyListFor(env, config),
    waitUntil: (promise) => ctx.waitUntil(promise),
    logError: (message, error) => console.error(message, error),
  };
  return handleDelivery(request, config, services, nowMs);
}

function r2Storage(bucket: R2Bucket): DeliveryStorage {
  const meta = (object: R2Object): StoredObject => ({
    size: object.size,
    contentType: object.httpMetadata?.contentType,
    etag: object.httpEtag,
    uploaded: object.uploaded,
  });
  return {
    async head(key) {
      const object = await bucket.head(key);
      return object ? meta(object) : null;
    },
    async get(key, range) {
      const object = await bucket.get(key, range ? { range } : {});
      if (!object || !('body' in object)) return null;
      return { ...meta(object), body: object.body };
    },
  };
}

function edgeCache(cache: Cache): DeliveryCache {
  return {
    match: (key) => cache.match(new Request(key.toString())),
    put: (key, response) => cache.put(new Request(key.toString()), response),
  };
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
