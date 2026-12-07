# 023 — Delivery tokens, URL scheme, edge verifier and deny list

- Status: accepted; amended by ADR 027 (Task 16): the edge's rules (token verification,
  path and scope rules, request handling) moved to the shared package `edge/shared`, used by
  the Worker and by the Node edge stub of the E2E suite
- Date: 2026-12-05
- Task: 12 (plan Task 12, README §5.3, §5.4, §7.4, §11)
- Builds on: ADR 012 (buckets, keys, immutable cache headers), ADR 021 (relative playlist
  URIs), ADR 022 (service-token scopes)
- Changes: ADR 012 and ADR 019 (one fixed key for the delivered file), the plan's URL scheme
  (`play` gets the profile version; `view` is new)
- Operations and Main's integration: [docs/delivery.md](../delivery.md). Test vectors:
  [docs/delivery-token-vectors.json](../delivery-token-vectors.json)

## Context

Outputs are private (ADR 012) and Streaming must stay off the playback path. Students fetch
playlists, segments, images and files from a CDN edge that checks a signed token in the URL
path and serves from its cache. Main signs those tokens itself; Streaming owns the format,
the verifier and a fallback signer. The edge needs no call to Streaming or Main.

## 1. The token, version 1 (normative)

```
v1.{claimsPart}.{signaturePart}

claimsPart    = base64url(UTF-8 JSON of the claims)                       no padding
signaturePart = base64url(HMAC-SHA256(key, ASCII "v1." + claimsPart))    no padding
key           = the UTF-8 bytes of the secret named by `kid`
```

| Claim | Type | |
|---|---|---|
| `aid` | string | the asset id, `ast_` + 26 Crockford base32 characters. Must equal the path's asset id |
| `scp` | `"play"` \| `"view"` \| `"download"` | must equal the path's scope |
| `pv` | integer ≥ 1 | **required for `play`**: must equal the path's `v{n}`. Ignored for other scopes |
| `exp` | integer | expiry, unix seconds |
| `kid` | string `[A-Za-z0-9._-]{1,64}` | which secret signed it |
| `sid` | string `[A-Za-z0-9_-]{1,64}`, optional | a random session id that only Main can map to a user |

- **No user id**, no email, nothing personal: tokens end up in CDN and browser logs.
- **Signers** (Main, Streaming) write the claims in the order `aid, scp, pv, exp, kid, sid`,
  without whitespace, leaving out absent ones. Their output then matches the vectors byte for
  byte.
- **Verifiers** never re-serialize: they check the signature over the received `claimsPart`,
  so any claim order verifies, and unknown claims are ignored (forward compatible).

**Verification, in this order** (the first failure decides the reason):

1. At most 1024 characters; three `.`-separated parts; the first is `v1`; the other two are
   base64url (`[A-Za-z0-9_-]+`). Otherwise `malformed`.
2. The claims part decodes to a UTF-8 JSON object with a valid `kid`. Otherwise `malformed`.
3. `kid` names a key in the verifier's set (current + previous). Otherwise `unknown_key`.
4. The HMAC matches, compared in constant time. Otherwise `bad_signature`.
5. The claims have the types above (`pv` for `play`). Otherwise `malformed`.
6. `now ≤ exp + skew` (skew 60 s). Otherwise `expired`.
7. `exp ≤ now + 24 h + skew`. Otherwise `lifetime_too_long`. This keeps every token inside
   the deny list's reach (§10), whatever a signer does.
8. `scp`, `aid` and (for `play`) `pv` match the request path. Otherwise `wrong_scope`,
   `wrong_asset`, `wrong_version`.

Any failure is **403**. The reason is in the JSON body (`{"error": "expired"}`), for
debugging; it reveals nothing a client couldn't work out.

**Test vectors:** docs/delivery-token-vectors.json has the test keys, signing cases (claims →
exact token), verification cases (token + path + time → result, covering every reason) and
path cases (§2). Streaming's tests, the Worker's tests and Main's implementation all check
against it. It is generated from the reference implementation
(`src/lib/delivery/delivery-token.ts`, `npm run delivery:vectors`); a unit test fails while
it is stale. The secrets in it are test values.

A future incompatible change is `v2`; verifiers can accept both during a transition.

## 2. URL scheme and object keys

```
/play/{assetId}/v{profileVersion}/{token}/{path}    → outputs/{assetId}/v{pv}/{path}
/view/{assetId}/{token}/{path}                       → outputs/{assetId}/{path}
/download/{assetId}/{token}/{displayFileName}        → outputs/{assetId}/file
```

| Scope | `{path}` may be | Served |
|---|---|---|
| `play` | `master.m3u8`; `{rendition or audio}/index.m3u8`, `init.mp4`, `seg_{n}.m4s`; `thumbs/{name}.jpg`, `thumbs/{name}.vtt` | inline |
| `view` | `file` (the image itself), `images/{variant}.{ext}`, `v{n}/poster.jpg` | inline; `file` only if its stored type is `image/*` |
| `download` | any name (the last segment, percent-encoded) | attachment |

- Anything else (another file, `..`, a bad asset id or version, an extra segment) is **404**.
- **`v{pv}` is in the play path**, so a re-encode (a new profile version) gets new URLs and
  cache entries, and a token for one version can't read another.
- **The relative URIs** in playlists and the thumbnail WebVTT (ADR 021) resolve under the same
  `/play/{assetId}/v{pv}/{token}/`, so one token covers every segment.
- **Cache key** = the path without the token: `/play/{aid}/v{pv}/{path}`, `/view/{aid}/{path}`,
  `/download/{aid}`. Every viewer shares it. The download name is never part of the cache key
  or the storage lookup.
- **One fixed key for the delivered file.** Documents were at `outputs/{id}/file/{safeName}`
  and images at `outputs/{id}/images/original.{ext}`; the edge couldn't find them from the
  asset id. Now the delivered file of a document, generic file or image is always
  `outputs/{assetId}/file` (with its real content type), and an image is viewed at the path
  `file`. `safeFileName()` is gone: the name comes from the URL. Files published before are
  moved by `npm run storage:relocate -- --apply` (dry run without `--apply`), once per
  environment.
- The path cases in the vectors name the `ObjectKeys` function that builds each key, and a
  test ties them: the edge's mapping can't drift from the layout.

## 3. Lifetimes (config)

| Scope | Lifetime | Config |
|---|---|---|
| `play` | video duration + 1 h, at least 1 h, at most 6 h | `DELIVERY_PLAY_TTL_EXTRA`, `_MIN`, `_MAX` |
| `view` | 24 h | `DELIVERY_VIEW_TTL` |
| `download` | 1 h | `DELIVERY_DOWNLOAD_TTL` |

- A lecture plays to the end on one token; renewal is the player's job, through Main (on a 403
  it asks Main for a new URL and resumes).
- The edge allows 60 s of clock skew and refuses tokens expiring more than 24 h ahead (§1
  step 7). Streaming refuses lifetimes over 24 h at startup.

## 4. Scopes

- `play`: the HLS files and thumbnails under the version folder. Not the poster.
- `view`: an image, its variants, a video's poster. Inline.
- `download`: the delivered file of a document, generic file or image. An attachment.
- A document is never shown inline through `view`: `file` is served only when its stored type
  is an image (otherwise 403 `not_viewable`), with `X-Content-Type-Options: nosniff` on every
  response. Inline HTML or PDF on the media domain is not something we serve.

## 5. Downloads: the file name

- Main appends the original file name as the last path segment, percent-encoded. It isn't
  in the token; changing it only changes `Content-Disposition`.
- The edge sanitizes it (no control characters or slashes, no surrounding dots or spaces, at
  most 200 characters, `download` if nothing is left) and sends RFC 6266
  `attachment; filename="<ASCII fallback>"; filename*=UTF-8''<percent-encoded name>`, so
  non-English names survive.
- Main should give the name the extension of the real type (the ready event's `contentType`):
  a `notes.pdf` that is really a DOCX downloads as `notes.docx`. The fallback endpoint does.

## 6. Origin and cache

- The Worker reads the outputs bucket through an **R2 binding**; the bucket stays private.
- **Edge cache** (Cache API, `caches.default`): every delivered object is immutable, so the
  cached copy has `Cache-Control: public, max-age=31536000, immutable` (1 year).
- **To the browser:** `Cache-Control: private, max-age=600` (`BROWSER_MAX_AGE_SECONDS`), so
  shared caches don't keep token URLs and a block (§10) reaches viewers within minutes.
- **Per-request headers** (CORS, `Content-Disposition`, the browser `Cache-Control`,
  `X-Edge-Cache: HIT|MISS|BYPASS`) are added **after** the cache lookup and never stored in
  the cached object.
- **HEAD** answers from the cache or `R2.head`. **Range** requests go to R2 with the range
  (206, `Content-Range`; 416 when unsatisfiable): R2 reads only those bytes, where slicing a
  cached object would read it from the start. A request with several ranges gets the whole
  object. `If-None-Match` gets 304.
- Objects above `CACHE_MAX_OBJECT_BYTES` (500 MiB, under Cloudflare's per-object limit) are
  served but not cached.
- **No purge on deletion:** token expiry and the deny list cover it.

## 7. Host and CORS

- **One delivery hostname per environment, on a custom domain**: the Cache API doesn't work on
  `workers.dev` (`workers_dev: false`).
- **CORS** for the configured LMS front-end origins (`ALLOWED_ORIGINS`): `GET, HEAD,
  OPTIONS`; the `Range` request header allowed; `Content-Length` and `Content-Range` exposed;
  no credentials; `Vary: Origin`. Other origins get no CORS headers (their pages can't read
  the responses) and a 403 preflight.

## 8. The Worker: where it lives, how it's tested

- `edge/cloudflare-worker/`: its own package (`package.json`, lock file, `tsconfig.json`),
  its own build (`wrangler`). Excluded from the service's TypeScript, Vitest, lint and Docker
  builds.
- **Tests** run inside workerd through Cloudflare's Vitest integration
  (`@cloudflare/vitest-plugin`, Miniflare's local R2, KV and Cache API): the shared vectors,
  the routes, valid, expired, tampered, wrong-scope and wrong-asset tokens, the previous key,
  a second viewer served from cache, the token not in the cache key, Range, HEAD, 304, CORS on
  allowed and other origins, the download name, the deny list, size limits, a misconfiguration
  failing closed. That package uses **Vitest 5**, which the plugin needs; the service stays on
  4.1.
- The handler takes the time as a parameter, so tests move it without fake timers.
- CI: a separate `edge` job (typecheck, tests, a `wrangler deploy --dry-run` bundle).
- **Deploy by hand** with `wrangler deploy --env staging|production` after a manual check on
  the staging zone (docs/delivery.md). No CI deploys.

## 9. Fallback endpoints (built now)

`POST /internal/v1/playback-sessions`, `/view-sessions`, `/download-sessions` (scope
`streaming:internal`):

- check the asset exists (404) and is `ready` (409 `ASSET_NOT_READY`), and that the scope fits
  its type (422 `NOT_DELIVERABLE`: playing a document, viewing a ZIP, a video without a poster,
  downloading a video)
- sign with the same `DeliveryTokenSigner` (one current key) and return the full URL and
  `expiresAt`; playback also `baseUrl` and `profileVersion`; view the image's variants; download
  the file name (the uploaded name with the real type's extension, unless Main passes one)
- optional `sessionId` → the `sid` claim
- create nothing, so 200, no idempotency key
- 503 `DELIVERY_NOT_CONFIGURED` without `DELIVERY_BASE_URL` and a signing key (all three
  settings or none; checked at startup)

## 10. Revocation: short lifetimes plus a deny list

- **Deny list by asset id** in **Workers KV**: key `asset:{assetId}`, a small JSON value
  (`blockedAt`, `blockedBy`, `reason`), expiring after `EDGE_DENY_LIST_TTL` (24 h, at least the
  longest token lifetime: checked at startup).
- The Worker checks it after the token and **before the cache**, so a cached copy isn't served
  either. Each Worker instance remembers an answer for 60 s (`DENY_LIST_CACHE_SECONDS`, also
  KV's own `cacheTtl`): a block reaches every edge within about a minute.
- If KV can't be read, the Worker serves (fail open, logged): a KV outage must not stop all
  playback, and blocks are rare. A token problem, in contrast, always fails closed.
- Streaming writes through the **`EdgeDenyList` port**: the Cloudflare KV adapter (REST API,
  `CLOUDFLARE_KV_NAMESPACE_ID`, `CLOUDFLARE_KV_API_TOKEN` with Workers KV Storage Edit) or the
  no-op adapter (`EDGE_DENY_LIST=none`, the default).
- **`POST /internal/v1/admin/assets/{assetId}/block`** (`streaming:admin`): 404 for an unknown
  asset, 503 `EDGE_DENY_LIST_NOT_CONFIGURED` with the no-op adapter (never a silent no-op).
  Blocking again extends it. Logged with the caller.
- **Task 13** blocks an asset automatically when it is deleted.
- **No user-level revocation:** Main stops issuing tokens to that user; their current tokens
  run out (at most 6 h for play).

## 11. Keys

- **One delivery key set per environment**, separate from the webhook secret and the
  service-token keys. Secrets are at least 32 random bytes; never in git.
- **Signers** (Main, Streaming) use one current `kid`; **the edge verifies** with current +
  previous, from the Worker secret `DELIVERY_KEYS` (JSON map `kid → secret`).
- **Rotation:** add the new key to the edge → switch the signers to it → remove the old key
  from the edge after 24 h (the longest token lifetime).

## Consequences

- Main signs tokens locally with this spec and the vectors, only for `ready` assets, and keeps
  from the ready event what the URLs need: `profileVersion` and `durationSeconds` (play),
  image `variants` (view), `contentType` (the download name's extension).
- The ready event of documents, files and images now carries `contentType` and `sizeBytes`;
  images also `width`, `height` and `variants` (additive).
- Existing delivered files must be relocated once (`npm run storage:relocate -- --apply`)
  before the edge serves them.
- Video can be switched on in production after a manual end-to-end check through the real
  path (Main signs, the edge verifies, the CDN serves relative URIs).
