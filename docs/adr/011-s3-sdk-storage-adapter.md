# 011 — Storage adapter on the AWS SDK v3, not @nestjs/storage

- Status: accepted
- Date: 2026-11-28
- Task: 3 (README D2, D4)

## Context
AGENTS.md asks us to prefer first-party Nest packages. `@nestjs/storage` (0.0.5) supports
presigned single PUTs with type and length constraints, ranged reads, streamed uploads with
`Cache-Control`, listing, and custom endpoints for R2 and MinIO. It has **no public multipart
API**: no create, per-part presigning, list parts, complete or abort. It has no delete-by-prefix,
and it does not expose its client. Direct-to-storage multipart uploads (Tasks 5 and 6) and
service-side completion from the stored parts list depend on those operations.

## Decision
- `StoragePort` (`src/common/storage/storage.port.ts`) declares every operation the plan
  lists. Callers use logical buckets (`originals`, `outputs`) and object keys only.
- `S3StorageService` (`src/lib/storage/`) implements it with `@aws-sdk/client-s3`,
  `@aws-sdk/s3-request-presigner` and `@aws-sdk/lib-storage`. It is bound in a `@Global()`
  `StorageModule` and imported by both runtimes.
- The provider is chosen **by configuration only**: `STORAGE_ENDPOINT`, `STORAGE_REGION`,
  credentials and `STORAGE_FORCE_PATH_STYLE`. A driver switch gets added only when a
  non-S3 adapter is written (e.g. native Azure Blob).
- SDK details the adapter depends on:
  - `requestChecksumCalculation: 'WHEN_REQUIRED'`. By default the SDK puts
    `x-amz-checksum-crc32` (computed over an empty body) and `x-amz-sdk-checksum-algorithm`
    into presigned URLs. Observed with SDK 3.1179. MinIO ignores them; a provider that enforces
    them rejects the real upload. The contract suite asserts they are absent.
  - Presigned PUTs pass `signableHeaders: content-type, content-length`. By default the S3
    presigner signs `Content-Length` but **not** `Content-Type`, so without this a browser
    could upload a different type. A mutation test confirmed the contract suite catches both.
  - Presigned URLs are signed with `Clock.now()`, so `expiresAt` and the signature agree.
  - `STORAGE_PRESIGN_ENDPOINT` (optional) signs browser-facing URLs against a different host
    than the one the service uses (e.g. Docker-internal vs public).

## Consequences
Errors map to stable codes: `OBJECT_NOT_FOUND`, `MULTIPART_UPLOAD_NOT_FOUND`,
`INVALID_STORAGE_REQUEST`. Revisit `@nestjs/storage` if it gains multipart primitives.
