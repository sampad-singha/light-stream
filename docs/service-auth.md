# Service-to-service authentication

Main calls the Streaming Service's internal API (`/internal/v1/…`) with a short-lived JWT.
Main signs it with an **Ed25519 private key** (`alg: EdDSA`). Streaming holds **only the
public keys** and verifies them. Decision and rules: [ADR 014](adr/014-service-auth-idempotency-and-api-contract.md).

## The token

Header:

```json
{ "alg": "EdDSA", "typ": "JWT", "kid": "main-2026-11" }
```

Claims:

| Claim | Value | Checked how |
|---|---|---|
| `iss` | `course-academy-main` | exact match (`SERVICE_AUTH_ISSUER`) |
| `aud` | `streaming-service` | exact match (`SERVICE_AUTH_AUDIENCE`) |
| `sub` | `main-app` | exact match (`SERVICE_AUTH_SUBJECT`) |
| `iat` | issue time, seconds | required; at most 30 s in the future, at most 5 min (+30 s) old |
| `exp` | `iat + 300` | required; rejected 30 s after it passes |
| `scope` | `streaming:internal` (space-separated list) | per route, after the checks above; see [Scopes](#scopes) |

Further rules:
- `exp − iat` may be at most `SERVICE_AUTH_TOKEN_MAX_LIFETIME_SECONDS` (300).
- `alg` must be `EdDSA`. RS256, HS256 (including HS256 keyed with the public key) and `none` are all refused.
- `kid` must name a configured key.
- There is no `jti` and no replay tracking. The short lifetime, TLS, and idempotency keys on writes cover it.
- Main should **reuse a token until shortly before it expires**, not sign one per request.

Send it as `Authorization: Bearer <token>`. A rejected token gets `401` with
`WWW-Authenticate: Bearer realm="streaming-internal"` and an `errorCode`:

| `errorCode` | Meaning | What Main does |
|---|---|---|
| `MISSING_CREDENTIALS` | no `Authorization` header | send one |
| `SERVICE_TOKEN_EXPIRED` | `exp` passed (beyond the skew) | sign a new token, retry |
| `SERVICE_TOKEN_INVALID` | anything else; `message` says what | fix the signer or config, don't retry blindly |

## Scopes

The `scope` claim says what a token may do (ADR 022 §7). It is a space-separated string, as
in OAuth (`"streaming:internal streaming:admin"`).

| Routes | Need |
|---|---|
| every `/internal/v1/…` route | `streaming:internal` |
| every `/internal/v1/admin/…` route (e.g. `POST admin/events/replay`), and `POST assets/{id}/retry` | `streaming:admin` instead |
| health probes (`/health/…`) | nothing: public |

- One scope doesn't include the other: an admin-only token can't call internal routes. A
  caller that needs both gets both in one claim.
- **Main mints admin-scoped tokens only on its admin backend paths**, never in the code that
  serves ordinary course traffic.
- A token without the needed scope is authenticated first (a bad token is still `401`), then
  gets `403`:

  ```http
  HTTP/1.1 403 Forbidden
  WWW-Authenticate: Bearer realm="streaming-internal", error="insufficient_scope", scope="streaming:admin"

  { "errorCode": "INSUFFICIENT_SCOPE", "message": "…", "correlationId": "…",
    "details": { "requiredScopes": ["streaming:admin"] } }
  ```

  Don't retry it: fix the token.
- Code: a route or controller declares `@RequireScope(SERVICE_SCOPES.admin)`
  (src/common/http/require-scope.decorator.ts); an `/admin` path needs `streaming:admin`
  whatever it declares. `ServiceScopeGuard` checks it, after the authentication guard.

## Configuration (Streaming)

| Variable | Example |
|---|---|
| `SERVICE_AUTH_CURRENT_KID` | `main-2026-11` |
| `SERVICE_AUTH_CURRENT_PUBLIC_KEY` | `MCowBQYDK2VwAyEA…` (base64 SPKI on one line, or PEM) |
| `SERVICE_AUTH_PREVIOUS_KID` / `_PUBLIC_KEY` | only during a rotation, both or neither |
| `SERVICE_AUTH_ISSUER`, `_AUDIENCE`, `_SUBJECT` | defaults above |
| `SERVICE_AUTH_TOKEN_MAX_LIFETIME_SECONDS`, `_CLOCK_SKEW_SECONDS` | `300`, `30` |

The service refuses to start if:
- a key isn't Ed25519
- a private key is pasted in by mistake
- only one half of the previous pair is set

Public keys aren't secrets, but treat the config as you would any other.

## Local development

```bash
npm run keys:generate        # Ed25519 keypair; sets SERVICE_AUTH_CURRENT_* in .env
TOKEN=$(npm run -s token:dev)
curl -H "Authorization: Bearer $TOKEN" localhost:3000/internal/v1/openapi.json
ADMIN=$(npm run -s token:dev -- --admin)   # scope "streaming:internal streaming:admin"
```

- Private keys are written to `.keys/service-auth/<kid>.private.pem`. That folder is
  git-ignored and the files are mode 0600. Never commit them, and never put them in Streaming's
  config.
- Integration tests don't use these files. Each test run generates its own throwaway keys
  (`test/support/service-auth-env.ts`).
- In CI, one throwaway public key is generated per job (`--print-env >> $GITHUB_ENV`).

## Rotating a key (no downtime)

1. Main generates a new keypair with a new `kid` (e.g. `main-2027-05`).
2. Streaming deploys with the new key as `CURRENT` and the old one as `PREVIOUS`. Both are
   accepted. Locally, `npm run keys:generate -- --rotate` does this in `.env`.
3. Main starts signing with the new key.
4. After every old token has expired (5 minutes is enough; wait a deploy cycle), Streaming
   removes `PREVIOUS`.

## Later: mTLS

The check is an `AuthenticationProvider` in `@nestjs/authentication`'s chain
(`ServiceTokenProvider`). An ingress that terminates mTLS can forward the verified identity.
A second provider can then read it, beside the token or instead of it, without changing any
route or guard.

## Not this mechanism: webhooks

Streaming → Main webhooks (Task 11) are signed with **HMAC-SHA256 and their own shared secret**.
They share no key with service tokens.
