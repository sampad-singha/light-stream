import { Module } from '@nestjs/common';
import { AuthenticationModule } from '@nestjs/authentication';
import { ServiceTokenProvider } from './infrastructure/service-token.provider.js';
import './domain/service-principal.js';

/**
 * Puts every route of the `api` runtime behind service authentication (a global guard);
 * `@Public()` opens one (health). Streaming only verifies tokens, so no signing key, sessions
 * or refresh tokens are configured. Imported by `ApiModule` only.
 */
@Module({
  imports: [AuthenticationModule.forRoot({})],
  providers: [ServiceTokenProvider],
})
export class ServiceAuthModule {}
