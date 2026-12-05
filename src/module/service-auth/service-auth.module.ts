import { Module } from '@nestjs/common';
import { AuthenticationModule } from '@nestjs/authentication';
import { ServiceTokenProvider } from './infrastructure/service-token.provider.js';
import { ServiceScopeModule } from './service-scope.module.js';
import './domain/service-principal.js';

/**
 * Puts every route of the `api` runtime behind service authentication (a global guard),
 * then checks the token's scopes (`ServiceScopeModule`, imported after
 * `AuthenticationModule` so its guard runs second: 401 before 403). `@Public()` opens a
 * route (health). Streaming only verifies tokens, so no signing key, sessions or refresh
 * tokens are configured. Imported by `ApiModule` only.
 */
@Module({
  // Order matters: global guards run in module scan order.
  imports: [AuthenticationModule.forRoot({}), ServiceScopeModule],
  providers: [ServiceTokenProvider],
})
export class ServiceAuthModule {}
