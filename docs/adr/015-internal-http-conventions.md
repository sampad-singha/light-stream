# 015 — Internal HTTP conventions

- Status: accepted
- Date: 2026-11-29
- Task: 4

## Decision

- **Routes:** a global prefix `internal` plus Nest URI versioning (controllers declare
  `version: '1'`), giving `/internal/v1/…`. The probes are excluded and stay at
  `/health/live` and `/health/ready`.
  - One function, `configureApiApp()`, applies this. It is shared by `main.api.ts`, the OpenAPI
    generator and the tests, so all three serve the same routes.
- **One error body:** every error is `{ errorCode, message, correlationId, details? }`, rendered by
  the global `HttpErrorFilter` through `toErrorResponse()`. That covers validation, auth,
  idempotency, domain errors and bugs.
  - Domain errors map to HTTP by their stable code (`ASSET_NOT_FOUND` → 404,
    `CONCURRENCY_CONFLICT` → 409, …).
  - Anything unexpected is a generic `500 INTERNAL_ERROR`. Its stack goes to the log, never to the
    caller.
  - Deliberate 5xx responses (e.g. `501 NOT_IMPLEMENTED`) are logged as warnings, not errors.
- **Readiness keeps Terminus's own body** on a 503 (`{ status, info, error, details }`), through a
  filter scoped to the health controller. Probes are not part of Main's contract, and the api and
  worker runtimes answer identically.
- **Correlation ID:**
  - Middleware runs before guards, so a 401 carries it too. It accepts Main's
    `X-Correlation-Id` when it matches `[A-Za-z0-9._:-]{1,128}`, and otherwise generates
    `req_<ULID>`. An unchecked value could inject lines into logs or headers.
  - It is echoed as a response header and kept in an AsyncLocalStorage request context.
  - `ContextAwareLogger` stamps it on every JSON log line. Jobs and webhooks carry it, and
    log lines also get `assetId`, `jobId` and the trace (ADR 026).
- **Validation:** Zod schemas on `@Body`, `@Param` and `@Query` through a global
  `StandardSchemaValidationPipe`. Failures are `400 VALIDATION_FAILED` with
  `details.issues[{ path, message }]`. The same schemas generate the OpenAPI document.
- **Only the api runtime serves the API:** controllers live in `*HttpModule`s that only
  `ApiModule` imports. The worker shares the repositories (`AssetModule`) but serves only
  `/health/*`; an integration test checks that it answers 404 for internal routes.
- **Responses never expose storage:** asset views show which output kinds exist, never object
  keys or URLs (README §2).
- **Layering:** application-layer use cases may use `@Injectable()` from `@nestjs/common` for DI.
  Vendor SDKs (Prisma, AWS, ioredis) stay in infrastructure, and `domain/` stays framework-free.
