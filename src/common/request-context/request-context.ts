import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContextStore {
  correlationId: string;
}

/**
 * Per-request values, available anywhere down the call chain without request-scoped
 * providers. A plain module singleton (not a provider) so the logger, which is created
 * before the DI container, can read it too.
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
} as const;
