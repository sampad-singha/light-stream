import {
  Module,
  type MiddlewareConsumer,
  type NestModule,
} from '@nestjs/common';
import { APP_FILTER, APP_PIPE } from '@nestjs/core';
import { CoreModule } from '../common/core.module.js';
import { CorrelationIdMiddleware } from '../common/http/correlation-id.middleware.js';
import { HttpErrorFilter } from '../common/http/http-error.filter.js';
import { createValidationPipe } from '../common/http/validation.pipe.js';
import { AppConfigModule } from '../config/config.module.js';
import { PrismaModule } from '../lib/database/prisma.module.js';
import { DeliveryTokensModule } from '../lib/delivery/delivery-tokens.module.js';
import { EdgeDenyListModule } from '../lib/edge/edge-deny-list.module.js';
import { JobsModule } from '../lib/jobs/jobs.module.js';
import { RedisModule } from '../lib/redis/redis.module.js';
import { StorageModule } from '../lib/storage/storage.module.js';
import { AssetHttpModule } from '../module/asset/asset-http.module.js';
import { AssetModule } from '../module/asset/asset.module.js';
import { DeliveryHttpModule } from '../module/delivery/delivery-http.module.js';
import { HealthModule } from '../module/health/health.module.js';
import { OutboxHttpModule } from '../module/outbox/outbox-http.module.js';
import { HttpIdempotencyModule } from '../module/reliability/http-idempotency.module.js';
import { ReliabilityModule } from '../module/reliability/reliability.module.js';
import { ServiceAuthModule } from '../module/service-auth/service-auth.module.js';
import { OpenApiModule } from './openapi/openapi.module.js';

/**
 * Root module of the `api` process: the internal HTTP API for Main. Never runs heavy work.
 * Request pipeline: correlation id → service auth and scopes (global guards) → idempotency
 * (`@Idempotent()` routes) → validation → handler → one error shape for everything.
 */
@Module({
  imports: [
    AppConfigModule,
    CoreModule,
    PrismaModule,
    RedisModule,
    StorageModule,
    JobsModule,
    DeliveryTokensModule,
    EdgeDenyListModule,
    HealthModule,
    AssetModule,
    ReliabilityModule,
    // Idempotency first: its interceptor must be the outermost global one, so a replay
    // passes through no other interceptor. (Guards run before every interceptor whatever
    // the module order, so the idempotency scope still sees the authenticated service.)
    HttpIdempotencyModule,
    ServiceAuthModule,
    AssetHttpModule,
    OutboxHttpModule,
    DeliveryHttpModule,
    OpenApiModule,
  ],
  providers: [
    { provide: APP_PIPE, useFactory: createValidationPipe },
    { provide: APP_FILTER, useClass: HttpErrorFilter },
  ],
})
export class ApiModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationIdMiddleware).forRoutes('{*splat}');
  }
}
