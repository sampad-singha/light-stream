# Manual checks against real Cloudflare

The checks that need the real Cloudflare account: R2, the Queue and the deployed Worker on a
zone. Each is ready to run, and skipped unless its credentials are set: nothing runs them by
default, in CI or locally. They are the gate for turning the video pipeline on in production
(ADR 021, ADR 027 §7; the release checklist in PROJECT.md).

Set up staging first: [cloudflare-staging-setup.md](cloudflare-staging-setup.md), then
`npm run check:staging` must pass.

Run them by hand (below), or all at once with the **Release gate** workflow
(`.github/workflows/release-gate.yml`, Actions → Release gate → Run workflow), which reads the
values from a GitHub environment named `release-gate`:

| Name | Kind | What |
|---|---|---|
| `E2E_R2_ENDPOINT` | secret | `https://<account-id>.r2.cloudflarestorage.com` |
| `E2E_R2_ACCESS_KEY_ID`, `E2E_R2_SECRET_ACCESS_KEY` | secrets | an R2 API token (Object Read & Write) limited to the buckets below |
| `E2E_R2_BUCKET`, `E2E_R2_OUTPUTS_BUCKET` | variables | the dev/staging buckets: names must contain `test`, `dev` or `staging` |
| `R2_TEST_ORIGINALS_BUCKET`, `R2_TEST_OUTPUTS_BUCKET` | variables | buckets for the contract suite: names must contain `test` |
| `E2E_CLOUDFLARE_ACCOUNT_ID`, `E2E_CLOUDFLARE_API_TOKEN` | secrets | the account; a token with Queues read and write |
| `E2E_CLOUDFLARE_QUEUE_ID` | variable | the dev queue that receives the bucket's object events |
| `E2E_EDGE_BASE_URL` | variable | the staging media host, e.g. `https://media-staging.example.com` |
| `E2E_EDGE_DELIVERY_KEY_ID` / `E2E_EDGE_DELIVERY_SECRET` | variable / secret | the staging Worker's current `DELIVERY_KEYS` entry |
| `E2E_EDGE_KV_NAMESPACE_ID` / `E2E_EDGE_KV_API_TOKEN` | variable / secret | the **staging** deny-list namespace; a token with Workers KV write |

Never use production buckets, namespaces or keys: the checks write test objects and a
2-minute deny-list entry (and delete what they wrote).

## 1. R2 events (Task 6)

The object-event backup trigger on real R2 and a real Cloudflare Queue: an object uploaded to
the bucket arrives as an event and confirms the upload.

- Prerequisites: the bucket's event notification on `originals/` to the queue, the queue's
  HTTP pull consumer ([object-events.md](object-events.md)); `npm run infra:up` (the test
  database and Redis database only).
- Run: `npm run test:r2-events` with `E2E_R2_ENDPOINT`, `E2E_R2_ACCESS_KEY_ID`,
  `E2E_R2_SECRET_ACCESS_KEY`, `E2E_R2_BUCKET`, `E2E_CLOUDFLARE_ACCOUNT_ID`,
  `E2E_CLOUDFLARE_QUEUE_ID`, `E2E_CLOUDFLARE_API_TOKEN` (environment or `.env`).
- Passes when: the event arrives, the upload is confirmed and the message is acknowledged.

## 2. The real edge (Task 12)

The deployed Worker on its zone, reading the staging R2 outputs bucket.

1. Deploy: `cd edge/cloudflare-worker && npx wrangler deploy --env staging`, after filling the
   `REPLACE_*` values in `wrangler.jsonc` and `npx wrangler secret put DELIVERY_KEYS --env staging`
   ([delivery.md](delivery.md)).
2. Run: `npm run test:edge-live` with `E2E_EDGE_BASE_URL`, `E2E_EDGE_DELIVERY_KEY_ID`,
   `E2E_EDGE_DELIVERY_SECRET`, `E2E_R2_ENDPOINT`, `E2E_R2_ACCESS_KEY_ID`,
   `E2E_R2_SECRET_ACCESS_KEY`, `E2E_R2_OUTPUTS_BUCKET`; for the deny list also
   `E2E_CLOUDFLARE_ACCOUNT_ID`, `E2E_EDGE_KV_NAMESPACE_ID`, `E2E_EDGE_KV_API_TOKEN`.
3. It checks (test/edge.live-spec.ts): a token plays; a second viewer's token is an edge cache
   `HIT` (the cache key has no token); a byte range is 206; an expired token is 403 `expired`
   and a renewed one plays; a forged token and another asset's token are 403; a blocked asset
   is 403 `blocked` within about a minute (when the KV variables are set).
4. Then by hand, once: play a staging video in the LMS player, pause past the token's expiry
   (or use a short `DELIVERY_PLAY_TTL_*` on staging) and check that playback continues after
   the renewal through Main. Until Main and the LMS exist, the test console (`npm run console`,
   [console.md](console.md)) plays both parts: its player renews the token on a 403 and resumes
   at the same position.

## 3. R2: the storage contract and one E2E flow

The provider check, by configuration only.

- Contract: `npm run test:storage` with `STORAGE_ENDPOINT` (R2), `STORAGE_REGION=auto`,
  `STORAGE_FORCE_PATH_STYLE=false`, `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`,
  `TEST_STORAGE_ORIGINALS_BUCKET` and `TEST_STORAGE_OUTPUTS_BUCKET` (names containing `test`;
  pre-create them if the token can't) ([storage-providers.md](storage-providers.md)).
- E2E flow: `npm run test:e2e:r2` with `E2E_R2_ENDPOINT`, `E2E_R2_ACCESS_KEY_ID`,
  `E2E_R2_SECRET_ACCESS_KEY`, `E2E_R2_BUCKET` (and `E2E_R2_OUTPUTS_BUCKET` if outputs live in
  another bucket). It starts the E2E stack with `docker-compose.e2e.r2.yml` (the api and the
  worker on R2, nothing else changed), runs the smoke suite (a document and a video, played
  through the Node edge stub reading R2) and deletes every asset it created.
- Passes when: both suites pass.

## 4. Load at the real edge

The edge measurements the local stack can't give (the Node stub has no cache).

- Prerequisites: check 2 passed; a staging video played once (the cache warms up); play
  tokens for it (`POST /internal/v1/playback-sessions` on staging Streaming, or signed with the
  staging delivery key).
- Run: `k6 run -e MEDIA_BASE=<E2E_EDGE_BASE_URL>/play/<assetId>/v1 -e TOKENS=<t1,t2,…>
  -e VIEWERS=200 -e DURATION=5m ops/load/k6/edge-viewers.js`
  (or `docker run --rm -v "$PWD/ops/load/k6:/scripts" grafana/k6:2.4.0 run …`).
- Record in [capacity.md](capacity.md): `edge_cache_hit` after the warm-up (target > 95 %) and
  `edge_storage_reads` (requests that reached R2), and R2's own Class B operation count for
  the run (dashboard → R2 → Metrics).
