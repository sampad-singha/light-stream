# Test console

A page for checking the service by hand before Main and the LMS front end exist: upload a file,
watch it process (each step, each rendition), play the video, view the image, download the
document, delete it, and see every webhook Main would receive.

```bash
npm run console          # http://localhost:4200, reads .env.staging
```

It is a test tool (`tools/console/`), never deployed. It plays two parts:

- **The LMS front end** (the page): uploads go straight from your browser to storage through
  presigned URLs, as in production. That is the real test of the bucket's CORS.
- **Main** (the server behind the page): signs service tokens with Main's private key
  (`.keys/staging/service-auth/<SERVICE_AUTH_CURRENT_KID>.private.pem`, from
  `npm run staging:secrets`), calls Streaming's API, and receives and verifies the webhooks. The
  browser never sees a token or a secret.

It listens on this machine only and refuses requests from other sites. It prints no secret.

## Setup (once)

In `.env.staging`, besides the Cloudflare values ([cloudflare-staging-setup.md](cloudflare-staging-setup.md)):

```ini
WEBHOOK_URL=http://localhost:4200/webhooks/streaming
CHECK_LMS_ORIGIN=http://localhost:4200
```

The bucket's CORS (and the Worker's `ALLOWED_ORIGINS`) must list `http://localhost:4200`. Open the
page as **`http://localhost:4200`**, not `127.0.0.1`: the browser's origin must match.

**Playback without a domain:** set `DELIVERY_BASE_URL=http://127.0.0.1:8787`. The console then also
runs the Node edge stub on that port: the Worker's own rules (`edge/shared`), reading your real R2
outputs bucket. With a domain, set `DELIVERY_BASE_URL=https://media-staging.<your-domain>`: the
page then plays from the real Worker.

## Running it

Four terminals, from the repository root, with Docker running and FFmpeg on `PATH` (the worker
transcodes on your machine):

```bash
# once: infrastructure and a separate local database for staging
npm run infra:up
docker compose exec postgres createdb -U streaming streaming_staging
npm run build
node --env-file=.env.staging node_modules/prisma/build/index.js migrate deploy

node --env-file=.env.staging dist/main.api.js        # 1: the api
node --env-file=.env.staging dist/main.worker.js     # 2: the worker
npm run console                                      # 3: the console → open http://localhost:4200
```

Stop a dev api or worker first: they use the same ports. After a code change, `npm run build`
again and restart both.

**With the service on the staging VM** ([oracle-staging.md](oracle-staging.md)), skip the
api and worker lines: `npm run staging:tunnel` in one terminal, `npm run console` in another.
The tunnel brings the VM's api to `127.0.0.1:3000` here and carries webhooks back to the console.

## What to check

| On the page | Shows that |
|---|---|
| The top bar: api and worker **ready**, webhooks **received here** | the runtimes start with the staging config and reach R2, PostgreSQL, Redis |
| **Upload** a video, a PDF, an image, a ZIP | the browser can PUT to R2 (CORS); files over 64 MiB use multipart parts |
| The asset turns **ready**; the processing table fills step by step, each rendition to 100 % | validation, metadata, transcoding, packaging, poster and thumbnails on the worker |
| **Play** | the master playlist and every segment come through the edge with a token; the log names the renditions |
| **View** (image, or a video's poster), **Download** (document, file) | view and download tokens; the download keeps the file name |
| **Webhooks received**: `uploaded`, `processing.started`, `processing.completed`, all **verified** | the outbox, the dispatcher and the signatures Main will check |
| A disguised file (an `.exe` renamed `.pdf`) **fails** with `TYPE_NOT_ALLOWED` or `UNSUPPORTED_FILE_TYPE` | the type is checked from the bytes |
| **Delete**: `deleting`, then `deleted` and an `asset.deleted` webhook | deletion removes every object |

**Attach** and **Detach** add and remove a reference (as Main does when a lesson uses a file);
**Retry** reprocesses a failed asset (admin). The page also renews a playback token when the edge
answers 403. **raw** shows Streaming's full answer for the selected asset.

## When something fails

| Symptom | Look at |
|---|---|
| "the PUT to storage was blocked" | the bucket's CORS doesn't list `http://localhost:4200`; or the page was opened on `127.0.0.1` |
| `STREAMING_UNREACHABLE` | the api isn't running, or `API_PORT` differs |
| `401` on every call | `SERVICE_AUTH_CURRENT_KID` doesn't match the key file in `.keys/staging/service-auth/`, or the api started with another env file |
| The asset stays `queued` | the worker isn't running, or `PIPELINE_<TYPE>_ENABLED=false` |
| Webhooks "REJECTED" | `WEBHOOK_SIGNING_*` differ between the api/worker and the console (same file?) |
| No webhooks at all | `WEBHOOK_URL` isn't the console's address, or the worker was started before it was set |
| `DELIVERY_NOT_CONFIGURED` on Play | `DELIVERY_BASE_URL` or the delivery key is missing |
| Play: 403 `unknown_key` or `bad_signature` | the Worker's `DELIVERY_KEYS` don't hold this key: `npm run staging:worker-secret` |
| Play: 404 from the Worker | the Worker's `OUTPUTS` binding is another bucket (wrangler.jsonc) |

The worker's and the api's JSON logs in their terminals say what happened to each job.
