/**
 * Delivery tokens (ADR 023): what a token grants. The signed format is in
 * src/lib/delivery/delivery-token.ts and ADR 023 §1.
 */
export const DELIVERY_SCOPES = ['play', 'view', 'download'] as const;
export type DeliveryScope = (typeof DELIVERY_SCOPES)[number];

export interface DeliveryGrant {
  readonly assetId: string;
  readonly scope: DeliveryScope;
  /** Required for `play`: the encoding profile version in the path (`v{n}`). */
  readonly profileVersion?: number;
  readonly expiresAt: Date;
  /** Main's random session id, which only Main can map to a user. Never a user id. */
  readonly sessionId?: string;
}

/** Port: signs delivery tokens with the current key. Main signs the same tokens itself. */
export abstract class DeliveryTokenSigner {
  /** `false` when no signing key is configured: nothing can be signed. */
  abstract readonly enabled: boolean;
  abstract sign(grant: DeliveryGrant): string;
}
