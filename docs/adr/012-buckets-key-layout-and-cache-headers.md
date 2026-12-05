# 012 — Two logical buckets, one key layout module, cache headers at upload

- Status: accepted (defaults chosen without explicit input; easy to change)
- Date: 2026-11-28
- Task: 3

> **Amended by ADR 024 (Task 13):** originals are `originals/{assetType}/{assetId}/source`, so
> lifecycle rules can target video originals by prefix; the upload session records each key.
>
> **Amended by ADR 023 (Task 12):** the delivered file of a document, generic file or image
> has one fixed key, `outputs/{assetId}/file`, so the edge verifier finds it from the asset
> id; the download name comes from the URL. `safeFileName()` was removed.

## Decision
**Buckets.** Two logical buckets, named by config:
- `STORAGE_ORIGINALS_BUCKET` (dev: `streaming-originals`)
- `STORAGE_OUTPUTS_BUCKET` (dev: `streaming-outputs`)

Keys keep their `originals/` or `outputs/` prefix, so both settings may name the **same**
bucket and nothing else changes. Separate buckets are the default because:
- the edge verifier and CDN only need read access to outputs
- originals and outputs can have different lifecycle rules (cold storage, abort incomplete
  multipart uploads)
- originals are never served

**Key layout.** `src/module/asset/domain/object-keys.ts` is the only place keys are built
(README §11). Each function returns `{ bucket, key }` or `{ bucket, prefix }`, ready for
`StoragePort`. Inputs are validated:
- asset IDs must match `ast_` + ULID
- profile versions are positive integers
- rendition, variant and thumbnail names are lowercase and URL-safe
- ~~document file names go through `safeFileName()`~~ (removed in Task 12: the delivered file
  is always `outputs/{assetId}/file`, ADR 023)

No caller can build a key that escapes its asset's prefix.

**Cache headers** are set at upload time, so they work on any CDN:
- Outputs default to `public, max-age=31536000, immutable`. Outputs never change, because a
  re-encode writes a new `v{n}/` folder.
- Originals default to `private, no-store`.
- Callers may pass an explicit `cacheControl`.

**Safety.** `deletePrefix` only accepts a relative prefix ending in `/`, so `outputs/ast_1/`
can never match `outputs/ast_10/`.

## Consequences
In R2 and S3, buckets are infrastructure: they are provisioned, given CORS for browser PUTs,
and given lifecycle rules outside the app. The service never creates buckets. Local MinIO
buckets come from the one-shot `minio-init` Compose service (`npm run infra:up`).
