# End-to-end and failure tests

How the E2E suite runs, what each failure scenario proves, and how to run the checks against
real Cloudflare. Decisions: [ADR 027](adr/027-e2e-failure-testing-and-hardening.md).

## The stack

`docker-compose.e2e.yml` is its own Compose project, `light-stream-e2e`, with its own network,
volumes and host ports. It never touches the dev stack's database, buckets or queues.

| Service | What | Host port (`E2E_*` to move it) |
|---|---|---|
| `api` | the **built** api image (`light-stream-api:e2e`) | 43000, `/metrics` 43002 |
| `worker` | the **built** worker image (`light-stream-worker:e2e`) | health 43001 |
| `worker-small-disk` | the worker image with a 64 MiB `/work` (disk-full scenario only) | 43001 |
| `postgres` | database `streaming_e2e_test` | 45432 |
| `redis` | the queues, database 15, prefix `streaming-e2e-test` | 46380 |
| `minio` | buckets `streaming-e2e-test-originals` / `-outputs` | 47000 |
| `toxiproxy` | TCP proxy between the **worker** and MinIO | API 48474 |

The api and the worker run **hardened, as in production**: read-only root filesystem, all
Linux capabilities dropped, `no-new-privileges`, uid 1000, only `/tmp` (and the worker's
`/work`) writable ([security.md](security.md)).

The test process on the host plays everyone else:

- **the fake Main** (port 44600): receives webhooks and verifies each signature as
  [webhooks.md](webhooks.md) tells Main to; it also renews playback for the "LMS player";
- **the fake Cloudflare Queues API** (44601): the worker pulls R2 object events from it
  (`OBJECT_EVENTS_SOURCE=cloudflare-queue`); tests publish events, duplicates included;
- **the Node edge stub** (44602): the Cloudflare Worker's rules (`edge/shared`, the same code)
  in front of the MinIO outputs bucket; `DELIVERY_BASE_URL` points at it.

Containers reach the first two through `host.docker.internal`. Every run generates its own
service-token keys, webhook, delivery and Cloudflare secrets (`vitest.config.e2e.ts`); they
reach the containers through the environment of `docker compose`, never a file.

The E2E stack shortens every window that a scenario waits for (sessions 60 s, webhook retry
window 2 min, play tokens video + 5 s, reconcilers every 5 s, lost work after 20–45 s, job
backoff 1–5 s, 5 video attempts). The values are in `docker-compose.e2e.yml`.

Sample media are generated at run time (FFmpeg test sources, sharp, a ZIP builder) and cached
in `node_modules/.cache/e2e-media`: no media in git.

## Running it

Needs Docker and FFmpeg on the host (FFmpeg only generates the sample media).

```bash
npm run test:e2e:smoke   # PR tier: one document + one ~10 s video, and the response scan
npm run test:e2e         # everything: flows + every failure scenario (~10 min locally)
npx vitest run --config ./vitest.config.e2e.ts test/e2e/failures/redis-flush.e2e-spec.ts
```

The global setup starts the stack (building the images unless `E2E_BUILD=false`), applies the
migrations, creates the buckets, and removes the stack and its volumes at the end
(`E2E_KEEP_STACK=true` keeps it for a look). Reports and every container's log go to
`test-results/e2e/` (`junit.xml`, `compose.log`).

| Tier | When | What |
|---|---|---|
| PR | every PR and push to main (`ci.yml`, job `images`) | build the images, Trivy, `test:e2e:smoke` |
| Nightly | 01:30 UTC, before each release (a `v*` tag), by hand (`nightly.yml`) | `test:e2e` |
| Release gate | by hand only (`release-gate.yml`) | real R2 and Cloudflare: [manual-checks.md](manual-checks.md) |

## The suites

| File | Tier | What it proves |
|---|---|---|
| `smoke.e2e-spec.ts` | PR | a PDF and a 10 s video: upload → processing → signed webhooks → delivery through the edge; a forged token is refused |
| `security.e2e-spec.ts` | PR | every route driven with real assets: no response or webhook holds a storage key, bucket, storage URL, credential, secret or stack trace; presigned upload URLs are ≤ 60 s and name exactly the session's object |
| `flows.e2e-spec.ts` | nightly | a multipart video (every rendition plays, poster), an image (inline, WebP variants), a ZIP (download name), a disguised `.exe` (fails on its bytes, first attempt), a deletion (Main told, edge 404) |
| `failures/*.e2e-spec.ts` | nightly | the failure scenarios below |

Route authentication (every route but health needs a token and the right scope, and is in the
OpenAPI document) is checked by `test/security.int-spec.ts` in `npm run test:int`.

## Failure scenarios and their expected outcome

| Scenario | How | Expected outcome |
|---|---|---|
| Worker killed mid-transcode | `docker kill -s SIGKILL` the worker while a rendition encodes, then start it | The lock expires; only the interrupted rendition runs again (attempts + 1); finished renditions keep their result; ready; one `completed` event |
| PostgreSQL restarts mid-job | `docker compose restart postgres` while a video processes | Readiness goes 503 and back; failed writes are a transient failure, retried; ready; Main gets all three events |
| Redis flushed | `FLUSHDB` on the E2E Redis while one video encodes and one waits | The reconcilers (timers not in Redis) replace every lost job, keeping finished renditions (`recoveryCount` ≥ 1); every asset reaches `ready`, documents and images uploaded after the flush too |
| Main down | the fake Main stops listening | Within the retry window: events wait (pending, attempts grow) and arrive once Main is back. Past it: dead; an admin replay delivers them with the same event ids |
| Duplicate object events | the same R2 event twice with one message id, once with another; Main's complete call late | One job, one `asset.uploaded`; every message acknowledged; the late complete call answers as before |
| Token expires during playback | the viewer pauses past the play token's expiry | The edge answers 403 `expired`; the player renews through Main and plays to the end; the edge never logs a token |
| Abandoned upload | a multipart upload with one part, a single PUT never sent | Both `expired` after the TTL; `asset.expired` to Main; the multipart upload aborted; nothing left in originals; a late complete is 409 |
| Disk full | `worker-small-disk` (64 MiB `/work`) and a ~30 MB source | The renditions wait in the queue (re-checked every 3 s) without using an attempt; the worker stays ready; a worker with room finishes it, every rendition on attempt 1 |
| Storage connection reset | Toxiproxy `limit_data`: downloads (MinIO → worker) cut after 256 KiB, then uploads (worker → MinIO) after 64 KiB | The attempt fails as transient, never as a broken file; once the network is back the retry succeeds; ready |

## The edge in E2E

`edge/shared` holds the delivery rules: token verification, the path → object mapping per
scope, the headers and the request handling. The Cloudflare Worker
(`edge/cloudflare-worker`) plugs in R2, the Cache API and the KV deny list; the Node edge stub
(`edge/node-stub`) plugs in an S3 client and no cache. Both are tested against the shared
token vectors (`npm test` runs them under Node, `npm run test:edge` in workerd). The deployed
Worker on a real zone is checked by the release gate ([manual-checks.md](manual-checks.md)).

`npm run edge:stub` runs the stub against the dev outputs bucket for local playback (set the
api's `DELIVERY_BASE_URL=http://localhost:8787`).
