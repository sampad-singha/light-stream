import {
  HttpStatus,
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiError } from '../../../common/http/api-error.js';
import {
  REQUIRED_SCOPES,
  requiredScopes,
  type ServiceScope,
} from '../../../common/http/require-scope.decorator.js';
import type { ServicePrincipal } from '../domain/service-principal.js';

export const INSUFFICIENT_SCOPE = 'INSUFFICIENT_SCOPE';

/**
 * `@nestjs/authentication` marks `@Public()` routes with this registry symbol (its
 * `AUTHENTICATION_PUBLIC`, which `@nestjs/authorization` reads the same way).
 */
const PUBLIC = Symbol.for('@nestjs/authentication:public');

interface ScopedRequest {
  path: string;
  user?: ServicePrincipal | null;
  res?: { setHeader(name: string, value: string): unknown };
}

/**
 * Checks the token's scopes after authentication (ADR 022 §7): `streaming:internal` for
 * every route, `streaming:admin` for `/admin` routes and those marked
 * `@RequireScope(SERVICE_SCOPES.admin)`. A token without them gets 403
 * `INSUFFICIENT_SCOPE`, with `WWW-Authenticate: Bearer error="insufficient_scope"`
 * (RFC 6750 §3.1). Registered after the authentication guard, so the caller is known.
 */
@Injectable()
export class ServiceScopeGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, targets)) return true;

    const request = context.switchToHttp().getRequest<ScopedRequest>();
    const required = requiredScopes({
      declared: this.reflector.getAllAndOverride<ServiceScope[] | undefined>(
        REQUIRED_SCOPES,
        targets,
      ),
      path: request.path,
    });
    // Authentication runs first; no caller here means it didn't: fail closed.
    const granted = request.user?.scopes ?? [];
    const missing = required.filter((scope) => !granted.includes(scope));
    if (missing.length === 0) return true;

    request.res?.setHeader(
      'WWW-Authenticate',
      `Bearer realm="streaming-internal", error="insufficient_scope", scope="${required.join(' ')}"`,
    );
    throw new ApiError(
      HttpStatus.FORBIDDEN,
      INSUFFICIENT_SCOPE,
      `The service token lacks the scope this route needs: ${missing.join(' ')}`,
      { requiredScopes: required },
    );
  }
}
