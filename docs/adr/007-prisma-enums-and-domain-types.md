# 007 — Prisma enums in the database, separate types in the domain

- Status: accepted
- Date: 2026-11-28
- Task: 2

## Decision
- Closed sets (asset status and type, upload mode and state, job pipeline and status, output
  kind, outbox status, idempotency state) are **PostgreSQL enums** via Prisma, so the database
  rejects invalid values even from raw SQL.
- The domain declares its own `as const` arrays and union types (`src/module/asset/domain/`).
  Domain and application code never import from `src/generated/prisma`.
- Repositories convert at one boundary, `infrastructure/prisma-mappers.ts`: one codec per enum
  with exhaustive records in **both** directions, so a value added on one side only fails to compile.

## Consequences
Adding a status is a migration plus a domain change plus a codec entry. Removing an enum value
needs a data migration first (PostgreSQL cannot drop enum values in place).
