# 001 — Hybrid module layout

- Status: accepted
- Date: 2026-11-28
- Task: 1

## Context
The plan asks for hexagonal layers (`domain`, `application`, `infrastructure`, `interfaces`).
CLAUDE.md asks for infrastructure integrations in `src/lib/<name>/` as `@Global()` modules and
feature modules in `src/module/<name>/`.

## Decision
Combine both:

```
src/
  main.api.ts / main.worker.ts   entry points
  runtime/                       ApiModule, WorkerModule, shared bootstrap
  config/                        env schema (zod) + AppConfigModule
  common/                        cross-cutting ports (Clock, IdGenerator), guards, interceptors
  lib/<name>/                    infrastructure integrations, @Global (database, redis, storage, ...)
  module/<feature>/
    domain/                      entities, state machine — no framework or vendor imports
    application/                 use cases + ports (abstract classes used as DI tokens)
    infrastructure/              adapters implementing the ports
    interfaces/                  controllers, queue consumers, schedulers
```

Ports are abstract classes so they double as Nest DI tokens without string tokens.

## Consequences
Both documents stay valid. Vendor SDKs may only be imported under `lib/` or a feature's
`infrastructure/`.
