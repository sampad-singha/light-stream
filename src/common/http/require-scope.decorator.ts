import { SetMetadata } from '@nestjs/common';

/**
 * The scopes a service token carries in its `scope` claim (space-separated, ADR 022 §7).
 * Every route needs `streaming:internal`; every `/admin` route, and any route marked
 * `@RequireScope(SERVICE_SCOPES.admin)`, needs `streaming:admin` instead.
 */
export const SERVICE_SCOPES = {
  internal: 'streaming:internal',
  admin: 'streaming:admin',
} as const;
export type ServiceScope = (typeof SERVICE_SCOPES)[keyof typeof SERVICE_SCOPES];

export const REQUIRED_SCOPES = 'service-auth:required-scopes';

/**
 * The scopes a controller or route needs instead of `streaming:internal`; the method's
 * wins over the class's. An `/admin` path needs `streaming:admin` whatever it declares.
 */
export const RequireScope = (...scopes: [ServiceScope, ...ServiceScope[]]) =>
  SetMetadata(REQUIRED_SCOPES, scopes);

/** `/internal/v1/admin` and anything under it. */
const ADMIN_PATH = /^\/internal\/v\d+\/admin(\/|$)/;

/** What a call to `path` needs: the declared scopes, plus admin for an `/admin` path. */
export function requiredScopes(input: {
  declared: readonly ServiceScope[] | undefined;
  path: string;
}): ServiceScope[] {
  const scopes = new Set<ServiceScope>(
    input.declared ?? [SERVICE_SCOPES.internal],
  );
  if (ADMIN_PATH.test(input.path)) {
    scopes.delete(SERVICE_SCOPES.internal);
    scopes.add(SERVICE_SCOPES.admin);
  }
  return [...scopes];
}

/** The `scope` claim as a list: space-separated (RFC 8693 §4.2); anything else is none. */
export function parseScopeClaim(claim: unknown): string[] {
  return typeof claim === 'string'
    ? claim.split(' ').filter((scope) => scope.length > 0)
    : [];
}
