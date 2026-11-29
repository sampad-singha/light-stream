# 014 — Service tokens, idempotency rules and the committed API contract

- Status: accepted
- Date: 2026-11-29
- Task: 4 (README §7.1, plan Task 4)

## 1. Asymmetric service tokens

**Decision.** Main authenticates with a short-lived JWT signed with its **Ed25519 private key**
(`alg: EdDSA`). Streaming holds **public keys only** and verifies. A leaked Streaming config
therefore can't be used to create tokens.

- **Algorithm:** pinned in config (`SERVICE_AUTH_ALGORITHM`, whose only allowed value is `EdDSA`).
  Every other `alg` is refused before key lookup: RS256, HS256 (including HS256 keyed with the
  public key, the classic algorithm-confusion attack) and `none`.
- **Keys:** the token header must carry a `kid`. Public keys are loaded from config, keyed by
  `kid`: `SERVICE_AUTH_CURRENT_*`, plus `SERVICE_AUTH_PREVIOUS_*` during rotation. Both are
  accepted, so rotation needs no downtime. Startup fails if a key isn't Ed25519, a private key
  is pasted in by mistake, or only half of the previous pair is set.
- **No network key fetching:** there is no JWKS endpoint for now.
- **Behind an interface:** `ServiceTokenProvider` is an `AuthenticationProvider` in
  `@nestjs/authentication`'s chain. Its global guard protects every route, and `@Public()` opens
  the health probes. An mTLS provider (identity forwarded by the ingress) can replace it or sit
  beside it without touching any route.
- **Webhooks are separate:** Streaming → Main webhooks (Task 11) use HMAC-SHA256 with their own
  shared secret. The two mechanisms share no key.

**Implementation.** `@nestjs/authentication`'s `JwtVerifier` builds one verifier per `kid`,
covering `iss`, `aud`, clock tolerance, `maxAge`, required claims, and the clock (through the
`Clock` port). Our provider adds the `kid` choice, the `sub` check and the lifetime cap. Tokens
for tests and local dev are signed with `node:crypto`. There is no JWT library dependency.

## 2. Claims and lifetime

All of these are config values with these defaults:

| Claim | Rule |
|---|---|
| `iss` | `course-academy-main`, exact |
| `aud` | `streaming-service`, exact |
| `sub` | `main-app`, exact; also the idempotency-key namespace |
| `iat`, `exp` | both required. Lifetime `exp − iat` ≤ 300 s. Clock skew 30 s on `exp` and `iat` (at most 30 s in the future, at most 300 + 30 s old). |

- **No `jti` replay tracking.** The 5-minute lifetime plus TLS is enough, and idempotency keys
  cover repeated writes.
- **Main reuses one token** until it is close to expiry. It does not sign one per request.
- **Error codes:** `MISSING_CREDENTIALS`, `SERVICE_TOKEN_EXPIRED` (sign a new one) and
  `SERVICE_TOKEN_INVALID`.

## 3. Idempotency

**Decision.** POSTs that create something require an `Idempotency-Key`
(`@Idempotent({ required: true })`; since Task 5 through `@IdempotentCreate()`, see ADR 016 §6). The implementation is the first-party `@nestjs/idempotency`
package, with our PostgreSQL store.

| Situation | Answer |
|---|---|
| No key, or a key that isn't 1–255 printable ASCII characters | `400 IDEMPOTENCY_KEY_REQUIRED` / `IDEMPOTENCY_KEY_INVALID` |
| Same key, different request (hash of method + URL + body + scope) | **`422 IDEMPOTENCY_KEY_REUSED`** |
| Same key while the first request is still running | **`409 IDEMPOTENCY_KEY_IN_USE`** with `Retry-After` (`IDEMPOTENCY_RETRY_AFTER_SECONDS`, 1 s) |
| Same key and request after completion | the stored status and body, plus `Idempotent-Replayed: true` |

- **Scope:** keys are namespaced by the authenticated service's `sub`.
- **What is stored:** successes and **deterministic 4xx**. Not stored, with the key released so a
  retry runs the handler again:
  - every **5xx**
  - the time- or state-dependent 4xx: 408, 409, 425 and 429 (401 and 403 can't reach a handler)
- **Retention:** `IDEMPOTENCY_RETENTION_HOURS` (24 h). Expired records are ignored by every
  operation. `PurgeExpiredIdempotencyRecords` deletes them in batches; Task 14 schedules it.
- **Crashed requests:** a request's lock is renewed while it runs and expires
  `IDEMPOTENCY_LOCK_TTL_SECONDS` (60 s) after its process stops renewing it. A retry may then
  take over. Writes check the owner token, so a stale attempt can't overwrite the new one.
- **The store:**
  - Taking a lock is one atomic `INSERT … ON CONFLICT DO UPDATE … WHERE expired`. Every other
    write is a compare-and-set on the owner token.
  - Keys are stored as SHA-256 hashes of the key's UTF-16 code units, because the package allows
    any length and any Unicode. A raw key overflowed the B-tree primary key limit.
  - Responses are stored as JSON text, because `jsonb` rejects `\u0000`.
  - The store passes the package's own contract suite, including its concurrency races.
- **Known limit:** completing the idempotency record is not in the same transaction as the
  handler's writes (the package doesn't support that). If a process crashes after committing
  the business write but before completing the record, the lock expires and a retry runs the
  handler again. **Task 5 (create upload) must stay safe in that case**, for example by deriving
  the asset's identity from the idempotency key, or by checking for an existing asset for it.
  *Resolved in Task 5:* the session stores the key under a UNIQUE constraint per caller, and a
  retry finds it (ADR 016 §5).
- **Amended in Task 5:** domain errors (`DomainError`) only became HTTP statuses in the global
  filter, so the package saw them as 500s and never stored a deterministic domain 4xx.
  `@IdempotentCreate()` converts them inside the idempotency layer (ADR 016 §6).

## 4. The committed contract

- The OpenAPI document is generated from code (`@nestjs/swagger`, Zod schemas):
  - served at `GET /internal/v1/openapi.json`, behind the same service auth
  - committed as `docs/openapi.json`, so contract changes show up in pull requests
- **CI regenerates it and fails** if it differs from the committed file
  (`npm run openapi:check`).
- **Breaking changes need a new API version** (`/internal/v2`): removing or renaming a field, or
  changing a type. **Adding optional fields is fine.**
- Endpoints that are in the contract but built in later tasks are marked
  `x-implementation-status: planned` and answer `501 NOT_IMPLEMENTED`. Their shapes may still
  change until they ship; the breaking-change rule applies from then on.
