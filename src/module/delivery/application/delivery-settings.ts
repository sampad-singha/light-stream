import type { DeliveryLifetimes } from '../domain/delivery-urls.js';

/** From `DELIVERY_*` and `EDGE_DENY_LIST_TTL` config (ADR 023). */
export abstract class DeliverySettings {
  /** The delivery hostname, e.g. https://media.example.com. Unset: no sessions (503). */
  abstract readonly baseUrl: string | undefined;
  abstract readonly lifetimes: DeliveryLifetimes;
  /** How long a block lasts at the edge: at least the longest token lifetime. */
  abstract readonly denyListTtlMs: number;
}
