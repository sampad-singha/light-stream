# 008 — Transactions, outbox writes and optimistic concurrency

- Status: accepted
- Date: 2026-11-28
- Task: 2 (README D6, rules 3–4)

## Decision
- `TransactionRunner` (port, `src/common/transaction/`) runs work in one transaction.
  `TransactionalPrisma` implements it with Prisma interactive transactions and keeps the
  transaction client in **AsyncLocalStorage**; repositories always use `prisma.db`, so they
  join a surrounding `run()` automatically. Nested `run()` joins the outer transaction.
- `Asset.transitionTo()` is the only way to change status. It checks the transition table,
  increments `version` and records an `AssetStatusChanged` event.
- `AssetRepository.save()` updates `WHERE id = ? AND version = persistedVersion` and, in the
  same transaction, inserts one `outbox_events` row per recorded event (`evt_` id, the
  `assetVersion` that change produced). Zero rows updated → `ConcurrencyConflictError`.
- `outbox_events` has `UNIQUE (asset_id, asset_version)`: one event per asset version.
- Creating an asset is not a status change and writes no event.

## Consequences
After a rolled-back transaction or a conflict, in-memory aggregates are stale: reload them.
