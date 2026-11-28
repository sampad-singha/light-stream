# 002 — Prisma ORM 7 with the pg driver adapter

- Status: accepted
- Date: 2026-11-28
- Task: 1

## Context
The service needs PostgreSQL access with versioned migrations. Nest also has first-party
TypeORM and Drizzle integrations.

## Decision
Use Prisma ORM 7 (`prisma-client` generator, output `src/generated/prisma`, `@prisma/adapter-pg`),
chosen by the team. `PrismaService` lives in `src/lib/database/` and is only used by
infrastructure adapters; repositories (Task 2) expose ports to the application layer.

- Migrations run as a separate step (`npm run db:migrate` = `prisma migrate deploy`), never on boot.
- The client connects lazily, so a process boots while the DB is down and reports not-ready.
- The generated client is not committed; `postinstall` regenerates it.

## Consequences
`prisma generate` loads `prisma7.config.ts`, which needs `DATABASE_URL` set (from `.env` or the
environment), including during `npm ci` in CI.
