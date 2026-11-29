import type { INestApplication, Type } from '@nestjs/common';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import type { App } from 'supertest/types.js';
import {
  serviceClaims,
  signToken,
  type ServiceClaimsOptions,
} from '../../scripts/service-auth/jwt.js';
import { ApiModule } from '../../src/runtime/api.module.js';
import { configureApiApp } from '../../src/runtime/configure-api-app.js';
import { TEST_CURRENT_KID, TEST_PREVIOUS_KID } from './service-auth-env.js';

/**
 * The real `api` runtime, configured exactly as `main.api.ts` does (prefix, versioning,
 * OpenAPI), optionally with extra controllers or provider overrides.
 */
export async function createApiApp(
  options: {
    controllers?: Type[];
    override?: (builder: TestingModuleBuilder) => TestingModuleBuilder;
  } = {},
): Promise<INestApplication<App>> {
  let builder = Test.createTestingModule({
    imports: [ApiModule],
    controllers: options.controllers ?? [],
  });
  if (options.override) builder = options.override(builder);
  const app = (await builder.compile()).createNestApplication<
    INestApplication<App>
  >({
    logger: false,
  });
  configureApiApp(app);
  await app.init();
  return app;
}

/** A service token signed as Main would, with the run's current key unless told otherwise. */
export function serviceToken(
  options: ServiceClaimsOptions & { key?: 'current' | 'previous' } = {},
): string {
  const { key = 'current', ...claims } = options;
  const privateKey =
    key === 'current'
      ? process.env.TEST_SERVICE_AUTH_CURRENT_PRIVATE_KEY
      : process.env.TEST_SERVICE_AUTH_PREVIOUS_PRIVATE_KEY;
  if (!privateKey) throw new Error('Test service-auth keys are not configured');
  return signToken({
    key: privateKey,
    kid: key === 'current' ? TEST_CURRENT_KID : TEST_PREVIOUS_KID,
    claims: serviceClaims(claims),
  });
}

export const bearer = (token = serviceToken()) => `Bearer ${token}`;
