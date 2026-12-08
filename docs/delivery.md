# Delivery: tokens, the edge verifier and the deny list

Students fetch video, images and files from the **delivery hostname**, a Cloudflare Worker on
a custom domain. It checks a signed token in the URL path, then serves from its edge cache or
the private R2 bucket. Streaming is never on this path. Decisions and the normative token spec:
[ADR 023](adr/023-delivery-tokens-and-edge-verifier.md). Test vectors:
[delivery-token-vectors.json](delivery-token-vectors.json).

```
Angular → Main: "play lecture 7"
Main: checks access, signs a token locally → https://media.example.com/play/{assetId}/v1/{token}/master.m3u8
Player → edge: master.m3u8, then 720p/index.m3u8, 720p/seg_0.m4s … (relative URIs, same token)
Edge: token ok? blocked? → edge cache → R2 on a miss
```

## For Main

### Building URLs

| What | URL | Token |
|---|---|---|
| Play a video | `{media}/play/{assetId}/v{profileVersion}/{token}/master.m3u8` | `scp: "play"`, `pv` = profileVersion |
| Show an image | `{media}/view/{assetId}/{token}/file` | `scp: "view"` |
| An image variant | `{media}/view/{assetId}/{token}/images/{name}.webp` | the same view token |
| A video's poster | `{media}/view/{assetId}/{token}/v{profileVersion}/poster.jpg` | `scp: "view"` |
| Download a document, file or image | `{media}/download/{assetId}/{token}/{encodeURIComponent(fileName)}` | `scp: "download"` |

- **Only for `ready` assets.** Everything the URLs need comes from the ready event
  (`asset.processing.completed`, docs/webhooks.md); keep it with the asset:
  - videos: `profileVersion`, `durationSeconds`, `hasPoster`
  - images: `variants` (`name`, `width`, `height`)
  - documents, files, images: `contentType` (for the download name's extension)
- **The download name** is the last path segment, only for `Content-Disposition`. Use the
  original name with the extension of `contentType` (`notes.pdf` that is a DOCX →
  `notes.docx`).
- **Lifetimes:** play = duration + 1 h (at least 1 h, at most 6 h), view 24 h, download 1 h.
  The edge refuses any token expiring more than 24 h ahead.
- **Renewal:** when the edge answers 403 (`{"error":"expired"}`), the player asks Main for a new
  URL and resumes from where it was.

### Signing

Implement ADR 023 §1 (about 20 lines with any HMAC-SHA256 library) and check it against every
case in delivery-token-vectors.json:

```text
claims    = {"aid":"ast_…","scp":"play","pv":1,"exp":1796482800,"kid":"dk-2026-12"}   (this order, no spaces; add "sid" last if used)
claimsPart = base64url(utf8(claims))                                       (no padding)
signature  = base64url(HMAC_SHA256(utf8(secret), "v1." + claimsPart))      (no padding)
token      = "v1." + claimsPart + "." + signature
```

- `sid` is optional: a random id for the viewing session that only Main can map to a user.
  Never put a user id, email or name in a token: tokens end up in CDN and browser logs.
- Sign with the **current** key only. The key set is per environment and separate from the
  webhook secret and the service-token keys.

### Until local signing is ready: the fallback endpoints

`POST /internal/v1/playback-sessions`, `/view-sessions`, `/download-sessions` with
`{ "assetId": "ast_…", "sessionId"?: "…" }` (download also `"fileName"?`). They sign with the
same key and return the full URL and `expiresAt` (see docs/openapi.json). Errors: 404
`ASSET_NOT_FOUND`, 409 `ASSET_NOT_READY`, 422 `NOT_DELIVERABLE`, 503 `DELIVERY_NOT_CONFIGURED`.

## The edge Worker (`edge/cloudflare-worker`)

```bash
cd edge/cloudflare-worker
npm ci
npm test            # workerd + Miniflare (local R2, KV, Cache API); the shared vectors
npm run typecheck
```

From the repository root, `npm run test:edge` runs the same tests.

The Worker's rules live in **`edge/shared`** (ADR 027 §2): token verification, the path → object
mapping per scope, the headers and the request handling (`handleDelivery`). The Worker plugs in
R2, the Cache API and the KV deny list (`src/index.ts`). The **Node edge stub**
(`edge/node-stub`) runs the same code against an S3-compatible bucket, without a cache: the E2E
suite uses it ([e2e.md](e2e.md)), and `npm run edge:stub` serves local playback from the dev
outputs bucket (set the api's `DELIVERY_BASE_URL=http://localhost:8787`). `npm test` runs the
shared vectors under Node as well.

### Configuration (`wrangler.jsonc`, per environment)

| Name | Kind | |
|---|---|---|
| `OUTPUTS` | R2 binding | the outputs bucket (private) |
| `DENY_LIST` | KV binding | the deny-list namespace (Streaming writes it) |
| `DELIVERY_KEYS` | **secret** | JSON map `{"kid": "secret", …}`: current + previous |
| `ALLOWED_ORIGINS` | var | the LMS front-end origins, comma-separated (CORS) |
| `BROWSER_MAX_AGE_SECONDS` | var | `600`: the browser's `Cache-Control: private, max-age` |
| `CLOCK_SKEW_SECONDS` | var | `60` |
| `MAX_TOKEN_LIFETIME_SECONDS` | var | `86400`: longer-lived tokens are refused |
| `DENY_LIST_CACHE_SECONDS` | var | `60`: how long an instance remembers a deny-list answer |
| `CACHE_MAX_OBJECT_BYTES` | var | `524288000`: larger objects are served, not cached |

### First setup of an environment

1. **R2:** the outputs bucket already exists (Streaming writes it). Keep it private: no public
   access, no `r2.dev` URL.
2. **KV:** `npx wrangler kv namespace create streaming-deny-list-staging`; put its id in
   `wrangler.jsonc` (`env.staging.kv_namespaces`) and in Streaming's
   `CLOUDFLARE_KV_NAMESPACE_ID`.
3. **Custom domain:** a hostname on a zone in the account, e.g. `media-staging.example.com`, as
   the route `{ "pattern": …, "custom_domain": true }`. Not `workers.dev`: the Cache API doesn't
   work there.
4. Replace every `REPLACE_*` value in the environment's section of `wrangler.jsonc` (bucket,
   KV id, hostname, `ALLOWED_ORIGINS`). These aren't secrets; commit them.
5. **Keys** (staging: [cloudflare-staging-setup.md](cloudflare-staging-setup.md) §8–9):
   - `npm run staging:secrets -- --only delivery` generates `DELIVERY_SIGNING_KEY_ID` and
     `DELIVERY_SIGNING_SECRET` into the git-ignored `.env.staging`, printing neither
   - `npm run staging:worker-secret` puts them into the Worker as `DELIVERY_KEYS`
     (`{"<kid>":"<secret>"}`) through `wrangler secret put`'s stdin
   - Streaming: those two and `DELIVERY_BASE_URL`; Main: the same key id and secret, in its
     secret store
6. **Streaming's deny list:** `EDGE_DENY_LIST=cloudflare-kv`, `CLOUDFLARE_ACCOUNT_ID`,
   `CLOUDFLARE_KV_NAMESPACE_ID`, and `CLOUDFLARE_KV_API_TOKEN` (a token with *Workers KV
   Storage: Edit*, nothing else).
7. **Relocate delivered files** published before Task 12, once:
   `npm run storage:relocate` (lists), then `npm run storage:relocate -- --apply`.

### Deploying (manual)

```bash
cd edge/cloudflare-worker
npm ci && npm test
npx wrangler deploy --env staging          # then the staging check below
npx wrangler deploy --env production       # only after the staging check passes
```

- `npx wrangler deployments list --env production` shows the versions;
  `npx wrangler rollback --env production` returns to the previous one.
- CI only tests and bundles (`wrangler deploy --dry-run`); it never deploys.

### Manual check on the staging zone

First the automated part: `npm run test:edge-live` (playback, cache hit, range, expiry and
renewal, tampering, the deny list; [manual-checks.md](manual-checks.md) §2). Then, with a ready
video, image and document in staging:

1. **Play** a lecture through Main in Chrome and Safari: it starts, seeks, switches quality.
   In the network panel, every playlist and segment URL has the same token, and the
   responses have `X-Edge-Cache` (`MISS` first, `HIT` for a second viewer on another browser).
2. **Expiry:** sign a play token that expires in 2 minutes (or use the fallback endpoint with a
   short `DELIVERY_PLAY_TTL_*` on staging): after expiry, segments get 403 `expired`, and the
   player recovers through Main.
3. **Tampering:** change one character of the token: 403 `bad_signature`. Use a view token on a
   play URL: 403 `wrong_scope`. Another asset's id in the path: 403 `wrong_asset`.
4. **Download** a document with a non-English name: the browser saves it under that name.
5. **View** the image and a variant inline; `view …/file` of the document gives 403.
6. **CORS:** from the LMS origin, hls.js loads; from another origin, the browser blocks it.
7. **Block** the video (`POST /internal/v1/admin/assets/{id}/block`, admin token): within about
   a minute, every request for it gets 403 `blocked`, cached or not.
8. **Range:** `curl -H 'Range: bytes=0-99' …/download/…` answers 206.

## Key rotation (no downtime)

1. Add the new key to the edge: `DELIVERY_KEYS` = `{"dk-old": "…", "dk-new": "…"}`
   (`wrangler secret put`, takes effect at once).
2. Switch the signers: Main and Streaming (`DELIVERY_SIGNING_KEY_ID`,
   `DELIVERY_SIGNING_SECRET`) sign with `dk-new`.
3. After 24 h (the longest token lifetime), remove `dk-old` from `DELIVERY_KEYS`.

## Blocking an asset

```bash
ADMIN=$(npm run -s token:dev -- --admin)
curl -X POST -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/json' \
  -d '{"reason":"takedown request"}' \
  localhost:3000/internal/v1/admin/assets/ast_…/block
```

- Every edge refuses the asset within about a minute, whatever tokens are out, until the
  entry expires (`EDGE_DENY_LIST_TTL`, 24 h). Blocking again extends it.
- Main must also stop issuing tokens for it; after the entry expires, only new tokens could
  reach it.
- There is no unblock endpoint: delete the KV key `asset:{assetId}` in the dashboard
  (`npx wrangler kv key delete --binding DENY_LIST --env production --remote "asset:ast_…"`).
- Without a deny list (`EDGE_DENY_LIST=none`) the endpoint answers 503, never a silent no-op.
