import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IdempotencyModule } from '@nestjs/idempotency';
import type { Env } from '../../config/env.schema.js';
import type { ServicePrincipal } from '../service-auth/domain/service-principal.js';
import { PrismaIdempotencyStore } from './infrastructure/prisma-idempotency.store.js';

/**
 * 4xx outcomes that depend on time or state rather than on the request, so a retry with the
 * same key must run again instead of replaying them. 401/403 never reach the handler (the
 * guard runs first) and are listed for completeness.
 */
const NOT_FINAL_4XX: ReadonlySet<number> = new Set([
  401, 403, 408, 409, 425, 429,
]);

/** Stored and replayed: successes and deterministic 4xx. Never 5xx, so a retry can try again. */
export function isFinalOutcome(status: number): boolean {
  return status < 500 && !NOT_FINAL_4XX.has(status);
}

/**
 * `Idempotency-Key` for the internal API (ADR 014), on `@nestjs/idempotency` with the
 * PostgreSQL store. Handlers opt in with `@Idempotent({ required: true })`.
 * - same key, different method/URL/body: 422 `IDEMPOTENCY_KEY_REUSED`
 * - same key while the first request runs: 409 `IDEMPOTENCY_KEY_IN_USE` + `Retry-After`
 * - replays carry `Idempotent-Replayed: true`
 * Keys are namespaced by the authenticated service (`sub`).
 */
@Module({
  imports: [
    IdempotencyModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => ({
        ttl:
          config.get('IDEMPOTENCY_RETENTION_HOURS', { infer: true }) *
          3_600_000,
        lockTtl:
          config.get('IDEMPOTENCY_LOCK_TTL_SECONDS', { infer: true }) * 1000,
        retryAfter:
          config.get('IDEMPOTENCY_RETRY_AFTER_SECONDS', { infer: true }) * 1000,
        scope: {
          http: (req: { user?: ServicePrincipal }) => req.user?.subject,
        },
        storeIf: (status: number) => isFinalOutcome(status),
      }),
    }),
  ],
  providers: [PrismaIdempotencyStore],
})
export class HttpIdempotencyModule {}
