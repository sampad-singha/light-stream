import {
  RequestMethod,
  VersioningType,
  type INestApplication,
} from '@nestjs/common';
import { buildOpenApiDocument } from './openapi/build-openapi-document.js';
import { OpenApiDocumentRegistry } from './openapi/openapi-document.registry.js';

/** Everything under `/internal`, except the probes, which load balancers call at fixed paths. */
export const API_PREFIX = 'internal';

/**
 * HTTP setup of the `api` runtime, shared by `main.api.ts`, the OpenAPI generator and the
 * tests, so all three serve exactly the same routes: `/internal/v{n}/…` and `/health/*`.
 * Call before `init()`/`listen()`.
 */
export function configureApiApp(app: INestApplication): void {
  app.setGlobalPrefix(API_PREFIX, {
    exclude: [
      { path: 'health/live', method: RequestMethod.GET },
      { path: 'health/ready', method: RequestMethod.GET },
    ],
  });
  app.enableVersioning({ type: VersioningType.URI });
  app.get(OpenApiDocumentRegistry).set(buildOpenApiDocument(app));
}
