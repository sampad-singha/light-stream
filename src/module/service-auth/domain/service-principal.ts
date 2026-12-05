/** The authenticated caller of the internal API. Today only Main (`sub = main-app`). */
export interface ServicePrincipal {
  /** The token's `sub`. Also the idempotency-key namespace. */
  subject: string;
  /** The `kid` whose key verified the token, for logs and rotation tracking. */
  keyId: string;
  /** The token's `scope` claim, split: `streaming:internal`, `streaming:admin` (ADR 022 §7). */
  scopes: readonly string[];
}

/** What the request is authenticated with: one verified service token. */
export interface ServiceTokenSession {
  keyId: string;
  issuedAt: Date;
  expiresAt: Date;
}

declare module '@nestjs/authentication' {
  interface AuthenticationTypes {
    user: ServicePrincipal;
  }
}
