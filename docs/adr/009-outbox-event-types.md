# 009 — An outbox event for every status change

- Status: accepted
- Date: 2026-11-28
- Task: 2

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
