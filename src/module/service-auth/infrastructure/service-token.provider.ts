import { Injectable, type ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AuthenticationError,
  AuthenticationProvider,
  AuthenticationRegistry,
  JwtError,
  JwtVerifier,
  type AuthenticationResult,
  type JwsAlgorithm,
  type JwtClaims,
} from '@nestjs/authentication';
import { Clock } from '../../../common/clock/clock.js';
import { parseScopeClaim } from '../../../common/http/require-scope.decorator.js';
import type { Env } from '../../../config/env.schema.js';
import type {
  ServicePrincipal,
  ServiceTokenSession,
} from '../domain/service-principal.js';
import { loadServicePublicKeys } from './service-public-keys.js';

export const SERVICE_TOKEN_INVALID = 'SERVICE_TOKEN_INVALID';
export const SERVICE_TOKEN_EXPIRED = 'SERVICE_TOKEN_EXPIRED';

const CHALLENGE = 'Bearer realm="streaming-internal"';
const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*)$/;

/**
 * Authenticates Main's `Authorization: Bearer <jwt>` (ADR 014): EdDSA only, key chosen by
 * `kid` among the configured public keys (current and previous), exact `iss`, `aud` and
 * `sub`, `exp`/`iat` within the clock skew, and a lifetime no longer than configured.
 * The `scope` claim is read into the principal; `ServiceScopeGuard` checks it per route.
 *
 * One provider in `@nestjs/authentication`'s chain: an mTLS provider (identity forwarded by
 * the ingress) can be registered beside it later without touching routes or guards.
 */
@Injectable()
export class ServiceTokenProvider extends AuthenticationProvider<
  ServicePrincipal,
  ServiceTokenSession
> {
  private readonly verifiers: ReadonlyMap<string, JwtVerifier>;
  private readonly algorithm: JwsAlgorithm;
  private readonly subject: string;
  private readonly maxLifetimeSeconds: number;
  private readonly skewMs: number;

  constructor(
    config: ConfigService<Env, true>,
    private readonly clock: Clock,
    registry: AuthenticationRegistry,
  ) {
    super();
    this.algorithm = config.get('SERVICE_AUTH_ALGORITHM', { infer: true });
    this.subject = config.get('SERVICE_AUTH_SUBJECT', { infer: true });
    this.maxLifetimeSeconds = config.get(
      'SERVICE_AUTH_TOKEN_MAX_LIFETIME_SECONDS',
      { infer: true },
    );
    this.skewMs =
      config.get('SERVICE_AUTH_CLOCK_SKEW_SECONDS', { infer: true }) * 1000;

    const keys = loadServicePublicKeys({
      SERVICE_AUTH_CURRENT_KID: config.get('SERVICE_AUTH_CURRENT_KID', {
        infer: true,
      }),
      SERVICE_AUTH_CURRENT_PUBLIC_KEY: config.get(
        'SERVICE_AUTH_CURRENT_PUBLIC_KEY',
        { infer: true },
      ),
      SERVICE_AUTH_PREVIOUS_KID: config.get('SERVICE_AUTH_PREVIOUS_KID', {
        infer: true,
      }),
      SERVICE_AUTH_PREVIOUS_PUBLIC_KEY: config.get(
        'SERVICE_AUTH_PREVIOUS_PUBLIC_KEY',
        { infer: true },
      ),
    });
    const rules = {
      algorithms: [this.algorithm],
      issuer: config.get('SERVICE_AUTH_ISSUER', { infer: true }),
      audience: config.get('SERVICE_AUTH_AUDIENCE', { infer: true }),
      clockTolerance: this.skewMs,
      // `iat` may be at most one lifetime old (plus skew): a token can't be kept for later.
      maxAge: this.maxLifetimeSeconds * 1000,
      required: ['iss', 'aud', 'sub', 'iat', 'exp'],
      now: () => this.clock.now().getTime(),
    };
    this.verifiers = new Map(
      [...keys].map(([kid, key]) => [kid, new JwtVerifier({ ...rules, key })]),
    );
    registry.registerProvider(this);
  }

  async authenticate(
    context: ExecutionContext,
  ): Promise<AuthenticationResult<
    ServicePrincipal,
    ServiceTokenSession
  > | null> {
    const header = this.header(context, 'authorization');
    // No credentials: let the next provider try, or the guard answer 401.
    if (header === undefined) return null;

    const token = BEARER.exec(header)?.[1];
    if (!token) throw invalid('Expected "Authorization: Bearer <jwt>"');

    const protectedHeader = decodeSegment(token.split('.')[0]!);
    if (!protectedHeader) throw invalid('Malformed token header');
    if (protectedHeader.alg !== this.algorithm) {
      throw invalid(
        `Algorithm "${String(protectedHeader.alg)}" is not accepted`,
      );
    }
    const keyId = protectedHeader.kid;
    if (typeof keyId !== 'string' || !keyId)
      throw invalid('Token header has no kid');
    const verifier = this.verifiers.get(keyId);
    if (!verifier) throw invalid('Unknown key id');

    let claims: JwtClaims;
    try {
      claims = await verifier.verify(token);
    } catch (error) {
      if (error instanceof JwtError) throw this.rejection(error, token);
      throw error;
    }

    if (claims.sub !== this.subject) throw invalid('Unexpected subject');
    const issuedAt = claims.iat!;
    const expiresAt = claims.exp!;
    if (expiresAt - issuedAt > this.maxLifetimeSeconds) {
      throw invalid(`Token lifetime exceeds ${this.maxLifetimeSeconds}s`);
    }

    return {
      // Scopes are checked per route by `ServiceScopeGuard` (403), not here (401).
      user: {
        subject: claims.sub,
        keyId,
        scopes: parseScopeClaim(claims.scope),
      },
      session: {
        keyId,
        issuedAt: new Date(issuedAt * 1000),
        expiresAt: new Date(expiresAt * 1000),
      },
    };
  }

  challenge(): string {
    return CHALLENGE;
  }

  /** Tells an expired token apart, so Main knows to sign a new one; everything else is invalid. */
  private rejection(error: JwtError, token: string): AuthenticationError {
    const exp = decodeSegment(token.split('.')[1]!)?.exp;
    const expired =
      typeof exp === 'number' &&
      exp * 1000 + this.skewMs <= this.clock.now().getTime();
    return expired
      ? new AuthenticationError('Token expired', {
          code: SERVICE_TOKEN_EXPIRED,
          challenge: CHALLENGE,
        })
      : invalid(error.message);
  }
}

function invalid(message: string): AuthenticationError {
  return new AuthenticationError(message, {
    code: SERVICE_TOKEN_INVALID,
    challenge: CHALLENGE,
  });
}

function decodeSegment(segment: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(segment, 'base64url').toString('utf8'),
    );
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
