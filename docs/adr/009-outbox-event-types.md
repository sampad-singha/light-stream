# 009 — An outbox event for every status change

- Status: accepted; **amended by ADR 022** (Task 11)
- Date: 2026-11-28
- Task: 2

> **Amended in Task 11 (ADR 022 §4):** only the six contract types are written. Reaching
> `queued` or `deleting` still increments the asset version but writes no event, and the
> existing rows were deleted. The payload is now exactly the webhook's `data`:
> `{ status, assetType }`, plus `errorCode`/`errorMessage` on failure and the ready facts on
> completion; `from` was dropped.

## Context
Rule 4 says every status change writes an outbox event, but the webhook contract (README §7.2)
has no event types for reaching `queued` or `deleting`.

## Decision
Every transition writes an event. Types match the contract where it has one
(`asset.uploaded`, `asset.processing.started`, `asset.processing.completed`,
`asset.processing.failed`, `asset.expired`, `asset.deleted`) and use internal names otherwise
(`asset.queued`, `asset.deleting`). Payload schema version 1: `{ assetType, from, status, errorCode }`.

## Open
Whether `asset.queued` and `asset.deleting` are published to Main is decided in Task 11. If
they are filtered out, Main sees gaps in `assetVersion`, which the contract already allows
(Main only requires each event to be newer than the last).
