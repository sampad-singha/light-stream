# 005 — Local S3 server: pgsty/minio community fork

- Status: accepted
- Date: 2026-11-28
- Task: 1

## Context
Plan rule 8 requires MinIO for vendor-free local dev. The official `minio/minio` image is no
longer published on Docker Hub, and `quay.io/minio/minio` requires authentication.

## Decision
Use `pgsty/minio` (a community rebuild of MinIO by the Pigsty project), pinned to a release tag
(`RELEASE.2026-08-04T00-00-00Z`). It is API-compatible, ships `mc`, and serves the console on 9001.

## Consequences
- It is a third-party image: keep it pinned and review before upgrading.
- Storage adapters only rely on the S3 API, so swapping to another S3-compatible server
  (RustFS, SeaweedFS) changes only `docker-compose.yml`.
