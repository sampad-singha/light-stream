# Memory — Main application integration guide

Last updated: 2026-12-10

## What was built

Added `docs/main-app-integration.md` for Main LMS developers and linked it from the root `README.md`. The guide covers the internal API, all 22 OpenAPI operations, non-API health/metrics endpoints, authentication, upload workflow, outgoing webhook verification and retries, delivery URLs, and integration responsibilities.

## Decisions made

The generated `docs/openapi.json` remains the canonical request/response contract; the new guide summarizes usage and links to the detailed service-auth, webhook, and delivery specs.

## Problems solved

Cross-checked the route list against the OpenAPI paths and documented the meta OpenAPI endpoint alongside the service endpoints.

## Current state

The guide and README link are complete. All 22 OpenAPI operations and the guide's relative links were verified; `git diff --check` passes.

## Next session starts with

No follow-up is pending. If the API contract changes, regenerate `docs/openapi.json` and update the route inventory in `docs/main-app-integration.md`.

## Open questions

None.
