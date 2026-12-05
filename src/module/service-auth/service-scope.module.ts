import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ServiceScopeGuard } from './interfaces/service-scope.guard.js';

/**
 * The scope check (ADR 022 §7), in its own module so it runs after authentication: Nest
 * runs global guards in the order their modules are scanned, and `ServiceAuthModule`
 * imports this one after `AuthenticationModule`. Declared in `ServiceAuthModule` itself,
 * it would run first and see no caller.
 */
@Module({
  providers: [{ provide: APP_GUARD, useClass: ServiceScopeGuard }],
})
export class ServiceScopeModule {}
