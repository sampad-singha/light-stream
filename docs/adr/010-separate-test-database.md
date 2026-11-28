# 010 — Integration tests use a separate, guarded test database

- Status: accepted
- Date: 2026-11-28
- Task: 2

## Decision
- Integration tests use `TEST_DATABASE_URL` (default `streaming_test` on the Compose Postgres).
  Vitest's global setup creates the database if missing and runs `prisma migrate deploy` once.
- Tests empty every table (`TRUNCATE … CASCADE`, except `_prisma_migrations`) before each test.
  Test files run one at a time because they share the database.
- Guards: the config refuses a URL whose database name does not end in `_test` or equals
  `DATABASE_URL`'s, and the truncate helper asks Postgres for `current_database()` and refuses
  unless it ends in `_test`.
- CI applies migrations to a fresh database and fails if `schema.prisma` and the migrations differ.
