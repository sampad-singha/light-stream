import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiError } from '../../../common/http/api-error.js';
import {
  REQUIRED_SCOPES,
  SERVICE_SCOPES,
  type ServiceScope,
} from '../../../common/http/require-scope.decorator.js';
import {
  INSUFFICIENT_SCOPE,
  ServiceScopeGuard,
} from './service-scope.guard.js';

const PUBLIC = Symbol.for('@nestjs/authentication:public');

function contextFor(input: {
  path: string;
  scopes?: string[];
  declared?: ServiceScope[];
  isPublic?: boolean;
  type?: string;
}) {
  const setHeader = vi.fn();
  const handler = () => undefined;
  class Controller {}
  if (input.declared)
    Reflect.defineMetadata(REQUIRED_SCOPES, input.declared, handler);
  if (input.isPublic) Reflect.defineMetadata(PUBLIC, true, Controller);
  const request = {
    path: input.path,
    user:
      input.scopes === undefined
        ? undefined
        : { subject: 'main-app', keyId: 'k1', scopes: input.scopes },
    res: { setHeader },
  };
  const context = {
    getType: () => input.type ?? 'http',
    getHandler: () => handler,
    getClass: () => Controller,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { context, setHeader };
}

describe('ServiceScopeGuard', () => {
  const guard = new ServiceScopeGuard(new Reflector());
  const { internal, admin } = SERVICE_SCOPES;

  it('lets an internal token call an internal route', () => {
    const { context } = contextFor({
      path: '/internal/v1/assets/a',
      scopes: [internal],
    });
    expect(guard.canActivate(context)).toBe(true);
  });

  it('lets an admin token call an /admin route', () => {
    const { context } = contextFor({
      path: '/internal/v1/admin/events/replay',
      scopes: [admin],
    });
    expect(guard.canActivate(context)).toBe(true);
  });

  it('rejects an internal-only token on an /admin route with 403 and WWW-Authenticate', () => {
    const { context, setHeader } = contextFor({
      path: '/internal/v1/admin/events/replay',
      scopes: [internal],
    });

    let error: unknown;
    try {
      guard.canActivate(context);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).getStatus()).toBe(403);
    expect(error).toMatchObject({
      errorCode: INSUFFICIENT_SCOPE,
      details: { requiredScopes: [admin] },
    });
    expect(setHeader).toHaveBeenCalledWith(
      'WWW-Authenticate',
      'Bearer realm="streaming-internal", error="insufficient_scope", scope="streaming:admin"',
    );
  });

  it('rejects an admin-only token on an internal route', () => {
    const { context } = contextFor({
      path: '/internal/v1/assets/a',
      scopes: [admin],
    });
    expect(() => guard.canActivate(context)).toThrow(ApiError);
  });

  it('honours @RequireScope on a route outside /admin', () => {
    const declared: ServiceScope[] = [admin];
    const path = '/internal/v1/assets/a/retry';
    expect(() =>
      guard.canActivate(
        contextFor({ path, scopes: [internal], declared }).context,
      ),
    ).toThrow(ApiError);
    expect(
      guard.canActivate(
        contextFor({ path, scopes: [admin], declared }).context,
      ),
    ).toBe(true);
  });

  it('rejects a token without a scope claim', () => {
    const { context } = contextFor({
      path: '/internal/v1/assets/a',
      scopes: [],
    });
    expect(() => guard.canActivate(context)).toThrow(ApiError);
  });

  it('fails closed when no caller was authenticated', () => {
    const { context } = contextFor({ path: '/internal/v1/assets/a' });
    expect(() => guard.canActivate(context)).toThrow(ApiError);
  });

  it('skips @Public() routes and non-HTTP contexts', () => {
    expect(
      guard.canActivate(
        contextFor({ path: '/internal/v1/health/live', isPublic: true })
          .context,
      ),
    ).toBe(true);
    expect(
      guard.canActivate(contextFor({ path: '', type: 'rpc' }).context),
    ).toBe(true);
  });
});
