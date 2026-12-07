import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContextStore {
  /** Main's X-Correlation-Id (or one generated for the request); a job inherits it. */
  correlationId?: string;
  /** The asset the request or job is about, once known (logs: `assetId`). */
  assetId?: string;
  /** The queue job running (logs: `jobId`). */
  jobId?: string;
}

/**
 * Per-request (and per-job) values, available anywhere down the call chain without
 * request-scoped providers. A plain module singleton (not a provider) so the logger, which is
 * created before the DI container, can read it too.
 */
const storage = new AsyncLocalStorage<RequestContextStore>();

export const RequestContext = {
  run<T>(store: RequestContextStore, fn: () => T): T {
    return storage.run(store, fn);
  },

  /** The current request's correlation id, or `undefined` outside a request. */
  correlationId(): string | undefined {
    return storage.getStore()?.correlationId;
  },

  /** Everything known about the current request or job (a copy). */
  current(): Readonly<RequestContextStore> | undefined {
    const store = storage.getStore();
    return store ? { ...store } : undefined;
  },

  /** Records the asset the current request turned out to be about. No-op outside one. */
  setAssetId(assetId: string): void {
    const store = storage.getStore();
    if (store) store.assetId = assetId;
  },
} as const;
