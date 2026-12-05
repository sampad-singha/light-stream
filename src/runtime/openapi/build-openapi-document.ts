import type { INestApplication } from '@nestjs/common';
import {
  DocumentBuilder,
  SwaggerModule,
  type OpenAPIObject,
} from '@nestjs/swagger';

/**
 * The internal API contract. Environment-independent (no hosts, no config values), so the
 * committed docs/openapi.json can be regenerated and compared byte for byte in CI.
 */
export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Course Academy Streaming Service — internal API')
    .setDescription(
      [
        'Called by Main only. Every route needs `Authorization: Bearer <service token>`:',
        'an EdDSA (Ed25519) JWT signed by Main, with `kid`, `iss`, `aud`, `sub`, `iat` and `exp`',
        '(lifetime at most 5 minutes). Errors are `{ errorCode, message, correlationId }`.',
        'Send `X-Correlation-Id` to trace a request; it is echoed on every response.',
        'POSTs that create something need an `Idempotency-Key`; replays carry',
        '`Idempotent-Replayed: true`. Operations marked `x-implementation-status: planned` are',
        'part of the contract but answer 501 until built.',
      ].join(' '),
    )
    .setVersion('1')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT (EdDSA)',
        description:
          'Service token signed by Main (ADR 014). Its `scope` claim needs `streaming:internal`; admin routes need `streaming:admin` instead (ADR 022).',
      },
      'service-token',
    )
    .build();
  return SwaggerModule.createDocument(app, config, {
    operationIdFactory: (_controller, method) => method,
  });
}
