# 013 — StoragePort contract suite, separate test buckets

- Status: accepted
- Date: 2026-11-28
- Task: 3 (plan rule 8)

## Decision
- `test/storage.contract.int-spec.ts` tests `StoragePort` behaviour only, never SDK details. It
  runs:
  - as part of `npm run test:int`
  - on its own with `npm run test:storage`, which needs no database or Redis
- It reads the normal `STORAGE_*` variables, so running it against R2 or S3 means changing env
  vars only (see `docs/storage-providers.md`).
- It writes only under a unique `contract-<time>-<random>/` prefix and deletes that prefix in
  `afterAll`, so it is safe on a shared bucket.
- Tests use separate buckets, `TEST_STORAGE_ORIGINALS_BUCKET` and `TEST_STORAGE_OUTPUTS_BUCKET`
  (default `streaming-test-*`). The test setup refuses a name that doesn't contain `test`, or
  that is also a dev bucket. It creates missing buckets: on MinIO always; on R2 or S3 only if
  the credentials may create buckets.

## Consequences
CI covers MinIO only. The R2 and S3 runs are manual until credentials exist. Task 16 makes them
a required check.
