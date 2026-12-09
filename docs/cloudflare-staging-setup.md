# Cloudflare staging setup

Dashboard labels checked against Cloudflare's documentation on **2026-12-08**. Where the docs
give no dashboard labels (creating buckets and queues, lifecycle fields), this guide uses
`wrangler` instead of guessing. If a label differs from what you see, say which step.

**Secrets never go into chat, screenshots, tickets or git.** They go into `.env.staging` only
(git-ignored). Most are shown **once**: paste them straight into the file.

All `npx wrangler …` commands run from `edge/cloudflare-worker`:

```bash
cd edge/cloudflare-worker
npx wrangler login          # opens the browser; pick the staging account
```

## What you collect, from where, and where it goes

| # | Value | Kind | Where you get it | Line in `.env.staging` |
|---|---|---|---|---|
| A | Account ID | not secret | Dashboard: press Ctrl+K → "Copy account ID" | `CLOUDFLARE_ACCOUNT_ID`, and inside `STORAGE_ENDPOINT` |
| B | R2 Access Key ID + Secret Access Key | **secret** | R2 token, [§6.1](#61-r2-keys) | `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY` |
| C | Queues API token | **secret** | API token, [§6.2](#62-queues-token) | `CLOUDFLARE_API_TOKEN` |
| D | KV API token | **secret** | API token, [§6.3](#63-kv-token) | `CLOUDFLARE_KV_API_TOKEN` |
| E | Event queue ID | not secret | `npx wrangler queues info …` ([§4](#4-queues)) | `CLOUDFLARE_QUEUE_ID` |
| F | Dead-letter queue ID | not secret | same | `CLOUDFLARE_DLQ_QUEUE_ID` |
| G | KV namespace ID | not secret | `npx wrangler kv namespace list` ([§7](#7-kv-namespace)) | `CLOUDFLARE_KV_NAMESPACE_ID`, and `wrangler.jsonc` |
| H | Delivery, webhook, service-token secrets | **secret** | **generated on your machine**: `npm run staging:secrets` | written for you |

There are **three** Cloudflare credentials (B, C, D). H does not come from Cloudflare.

## Names

| Resource | Name |
|---|---|
| R2 bucket, originals | `streaming-originals-staging` |
| R2 bucket, outputs | `streaming-outputs-staging` |
| Queue | `streaming-object-events-staging` |
| Dead-letter queue | `streaming-object-events-staging-dlq` |
| KV namespace | `streaming-deny-list-staging` |
| Worker | `streaming-edge-staging` |
| Media hostname | `media-staging.<your-domain>` (needs a domain on Cloudflare, [§9](#9-the-worker)) |

## 1. R2 buckets

R2 must be enabled on the account first (dashboard → **R2 object storage**; it asks for a plan).

```bash
npx wrangler r2 bucket create streaming-originals-staging
npx wrangler r2 bucket create streaming-outputs-staging
```

Keep both **private**. Dashboard: **R2 object storage → Overview** → the bucket → **Settings**:
**Public Development URL** stays disabled, and **Custom Domains** stays empty.

## 2. CORS (originals bucket only)

The browser uploads straight to R2, so this bucket must allow `PUT` from your front end. With no
front end yet, that is `http://localhost:4200`.

**Either** in the dashboard: bucket → **Settings** → **CORS Policy** → **Add CORS policy** →
**JSON** tab → paste → **Save**:

```json
[
  {
    "AllowedOrigins": ["http://localhost:4200"],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["content-type"],
    "MaxAgeSeconds": 3600
  }
]
```

**Or** with wrangler, which wants a **different shape** (`r2-cors-originals.json`):

```json
{ "rules": [ { "allowed": { "origins": ["http://localhost:4200"], "methods": ["PUT"], "headers": ["content-type"] }, "maxAgeSeconds": 3600 } ] }
```

```bash
npx wrangler r2 bucket cors set streaming-originals-staging --file r2-cors-originals.json
npx wrangler r2 bucket cors list streaming-originals-staging
```

Don't paste one format where the other is expected. When a real front end exists, add its origin.

## 3. Lifecycle rules

```bash
npx wrangler r2 bucket lifecycle add streaming-originals-staging abort-multipart "" --abort-multipart-days 3
npx wrangler r2 bucket lifecycle add streaming-originals-staging video-originals-ia originals/video/ --ia-transition-days 30
npx wrangler r2 bucket lifecycle add streaming-outputs-staging abort-multipart "" --abort-multipart-days 3
npx wrangler r2 bucket lifecycle list streaming-originals-staging
npx wrangler r2 bucket lifecycle list streaming-outputs-staging
```

Each bucket also has R2's own 7-day multipart rule; leaving it is harmless. Skip the second
command if your plan has no Infrequent Access. The dashboard equivalent is bucket → **Settings**
→ **Object Lifecycle Rules** → **Add rule**.

## 4. Queues

Retention depends on your Workers plan: **Free keeps messages 24 hours and can't be changed**;
Paid allows up to 14 days (default 4).

```bash
# Free plan:
npx wrangler queues create streaming-object-events-staging
npx wrangler queues create streaming-object-events-staging-dlq

# Paid plan instead:
npx wrangler queues create streaming-object-events-staging --message-retention-period-secs 345600
npx wrangler queues create streaming-object-events-staging-dlq --message-retention-period-secs 1209600
```

Then, on both plans, turn on **HTTP pull** (the service pulls; no Worker consumes this queue):

```bash
npx wrangler queues consumer http add streaming-object-events-staging \
  --batch-size 10 --message-retries 5 \
  --dead-letter-queue streaming-object-events-staging-dlq \
  --visibility-timeout-secs 60

npx wrangler queues info streaming-object-events-staging        # copy the queue ID  → E
npx wrangler queues info streaming-object-events-staging-dlq    # copy the queue ID  → F
```

Set `CLOUDFLARE_QUEUE_MESSAGE_RETENTION_SECONDS` to **86400** (Free) or **345600** (Paid).

## 5. Event notification

Do this **after** §4: the queue must exist with HTTP pull on.

```bash
npx wrangler r2 bucket notification create streaming-originals-staging \
  --event-types object-create --prefix "originals/" \
  --queue streaming-object-events-staging
```

Dashboard equivalent: bucket → **Settings** → **Event notifications** → **Add notification**.
Either way: event type `object-create`, prefix **`originals/`**, this bucket only.

## 6. The three credentials

### 6.1 R2 keys

1. **R2 object storage → Overview** → under **Account Details**, **Manage** next to **API Tokens**.
2. **Create Account API token** (survives people leaving; a *User* token also works).
3. Permission: **Object Read & Write**. Scope it to the two staging buckets.
4. Create. Copy **Access Key ID** and **Secret Access Key** into `STORAGE_ACCESS_KEY_ID` and
   `STORAGE_SECRET_ACCESS_KEY`. The secret is shown once. You don't need any other value on
   that page except the endpoint:
   `STORAGE_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com`

### 6.2 Queues token

1. **Manage account → Account API tokens** → **Create token** → start from scratch (a custom
   token). (A user token under **My Profile → API Tokens → Create Custom Token** also works.)
2. Name `streaming-staging-queues`. Permission: **Account → Queues → Edit** (acknowledging a
   message writes to the queue, so Read is not enough). Scope: this account.
3. **Continue to summary** → **Create token** → paste into `CLOUDFLARE_API_TOKEN`.

### 6.3 KV token

The same steps; name `streaming-staging-kv`, permission **Account → Workers KV Storage → Edit**,
nothing else. Paste into `CLOUDFLARE_KV_API_TOKEN`.

Don't create a token for deploying: `npx wrangler login` covers it.

## 7. KV namespace

```bash
npx wrangler kv namespace create streaming-deny-list-staging
npx wrangler kv namespace list        # copy the id  → G
```

If `create` offers to add the binding to your config file, answer **no**: `wrangler.jsonc` already
has the binding, with a placeholder you replace in §9.

## 8. `.env.staging`

From the repository root:

```bash
cp .env.staging.example .env.staging     # skip if you already have it
npm run staging:secrets                  # writes H; prints no secret
```

There is no Main app, so for now the api and worker run **on your machine** against real
Cloudflare, with a separate local database. Use these lines exactly (nothing here is secret):

```ini
NODE_ENV=production
DEPLOYMENT_ENVIRONMENT=staging
SERVICE_VERSION=local-staging
LOG_FORMAT=json
DATABASE_URL=postgresql://streaming:streaming@localhost:5432/streaming_staging
REDIS_URL=redis://localhost:6380/3
JOB_QUEUE_PREFIX=streaming-staging
STORAGE_REGION=auto
STORAGE_FORCE_PATH_STYLE=false
STORAGE_ORIGINALS_BUCKET=streaming-originals-staging
STORAGE_OUTPUTS_BUCKET=streaming-outputs-staging
OBJECT_EVENTS_SOURCE=cloudflare-queue
EDGE_DENY_LIST=cloudflare-kv
PIPELINE_VIDEO_ENABLED=true
CHECK_LMS_ORIGIN=http://localhost:4200
```

Then add `STORAGE_ENDPOINT`, the values A–G, and:

- `DELIVERY_BASE_URL=https://media-staging.<your-domain>` with a domain (§9), or
  `DELIVERY_BASE_URL=http://127.0.0.1:8787` without one (the test console then runs a local edge
  that reads your R2 outputs bucket; §11).
- `WEBHOOK_URL=http://localhost:4200/webhooks/streaming`: the test console plays Main and checks
  every webhook's signature (§11). Keep the generated webhook key and secret.

**A line with nothing after `=` is an error**, not "unset": delete the lines you don't use.

## 9. The Worker

**This step needs a domain whose DNS is on this Cloudflare account** (an "active zone"). Without
one, skip §9: storage, queue, events and KV can still be checked, but delivery and playback on the
real edge can't. A `workers.dev` address is not a supported substitute here (`workers_dev` is
off, and Cloudflare documents the edge cache for custom domains only).

**Without a domain**, set `DELIVERY_BASE_URL=http://127.0.0.1:8787` and keep the two
`DELIVERY_SIGNING_*` lines: the test console (§11) then runs the Node edge stub on that port, with
the same token rules as the Worker, reading your R2 outputs bucket. Everything but the real
Cloudflare edge (its cache, the KV deny list on playback) can then be checked from the browser.

1. The hostname `media-staging.<your-domain>` must have **no existing DNS record**.
2. In `edge/cloudflare-worker/wrangler.jsonc`, under `env.staging`, replace:

   | Placeholder | Value |
   |---|---|
   | `REPLACE_STAGING_MEDIA_HOST` | `media-staging.<your-domain>` |
   | `REPLACE_STAGING_OUTPUTS_BUCKET` | `streaming-outputs-staging` |
   | `REPLACE_STAGING_KV_NAMESPACE_ID` | value G |
   | `REPLACE_STAGING_LMS_ORIGINS` | `http://localhost:4200` |

3. Deploy (creates the domain and certificate), then set the secret:

   ```bash
   cd edge/cloudflare-worker && npm ci && npx wrangler deploy --env staging && cd ../..
   npm run staging:worker-secret -- --dry-run   # shows key ids only
   npm run staging:worker-secret                # sets DELIVERY_KEYS; nothing is printed
   ```

   You don't need to add anything in the dashboard. To confirm: **Workers & Pages** →
   `streaming-edge-staging` → **Settings** → **Domains & Routes** shows the domain, and
   **Variables and Secrets** lists `DELIVERY_KEYS`.

## 10. Check everything

```bash
npm run check:staging
```

Run it while the staging worker is **not** running (it pulls from the same queue). It prints no
secret and deletes what it writes.

| Result line | If it fails, look at |
|---|---|
| wrangler.jsonc staging section | §9 placeholders |
| configuration | §8 (an empty line, a missing value) |
| storage, presigned uploads | §1, §6.1, `STORAGE_ENDPOINT` |
| CORS | §2 |
| lifecycle rules (may warn that the token can't read them) | §3, confirm with `lifecycle list` |
| object event, queue consumer | §4, §5, §6.2 |
| KV deny list | §6.3, §7 |
| Worker on its domain | §9 |

On the Free plan, set the retention line to 86400 or this reports a mismatch. Without a domain,
the wrangler and Worker checks are skipped (`DELIVERY_BASE_URL` is local); that is expected.

## 11. Running without Main or a front end

### Start the service locally

From the repository root, with Docker running and FFmpeg on `PATH`:

```bash
npm run infra:up
docker compose exec postgres createdb -U streaming streaming_staging     # once
npm run build
node --env-file=.env.staging node_modules/prisma/build/index.js migrate deploy
node --env-file=.env.staging dist/main.api.js       # terminal 1
node --env-file=.env.staging dist/main.worker.js    # terminal 2
npm run console                                     # terminal 3, then open http://localhost:4200
```

`.env.staging` wins over `.env`; a variable only in `.env` (ports, `LOG_LEVEL`) still applies.
Stop any dev api/worker first: they use the same ports.

### The test console (plays Main and the front end)

`npm run console` serves a page on `http://localhost:4200` that does what Main and the LMS front
end will do: upload a file from the browser straight to R2 (single or multipart), watch it
process, play the video with hls.js, open a view or download link, attach, detach, retry, delete,
and list every webhook with its signature checked. It signs Main's service tokens with the
private key from `.keys/staging/`; the browser never sees a token or a secret. Without a domain it
also runs the local edge on `127.0.0.1:8787`. Step by step, and what to look at:
[console.md](console.md).

### On a VM instead of the laptop

[oracle-staging.md](oracle-staging.md): the same service on an Oracle Cloud free Arm VM
(`npm run staging:push`), tested with the same console through an SSH tunnel.

### The pending manual checks, from the terminal

Put these in a second file, `.env.e2e` (git-ignored), so the tests don't pick up the rest of your
staging settings. Copy each value from `.env.staging`:

```ini
E2E_R2_ENDPOINT=            # = STORAGE_ENDPOINT
E2E_R2_ACCESS_KEY_ID=       # = STORAGE_ACCESS_KEY_ID
E2E_R2_SECRET_ACCESS_KEY=   # = STORAGE_SECRET_ACCESS_KEY
E2E_R2_BUCKET=streaming-originals-staging
E2E_R2_OUTPUTS_BUCKET=streaming-outputs-staging
E2E_CLOUDFLARE_ACCOUNT_ID=  # = CLOUDFLARE_ACCOUNT_ID
E2E_CLOUDFLARE_QUEUE_ID=    # = CLOUDFLARE_QUEUE_ID
E2E_CLOUDFLARE_API_TOKEN=   # = CLOUDFLARE_API_TOKEN
E2E_EDGE_BASE_URL=          # = DELIVERY_BASE_URL
E2E_EDGE_DELIVERY_KEY_ID=   # = DELIVERY_SIGNING_KEY_ID
E2E_EDGE_DELIVERY_SECRET=   # = DELIVERY_SIGNING_SECRET
E2E_EDGE_KV_NAMESPACE_ID=   # = CLOUDFLARE_KV_NAMESPACE_ID
E2E_EDGE_KV_API_TOKEN=      # = CLOUDFLARE_KV_API_TOKEN
```

```bash
# R2 events (needs infra up; stop the staging worker first)
node --env-file=.env.e2e node_modules/vitest/vitest.mjs run --config ./vitest.config.r2-events.ts
# the real edge (needs §9)
node --env-file=.env.e2e node_modules/vitest/vitest.mjs run --config ./vitest.config.edge-live.ts
# one end-to-end flow on R2 (builds the images; uses the local edge stub)
node --env-file=.env.e2e node_modules/vitest/vitest.mjs run --config ./vitest.config.e2e-r2.ts
```

The storage contract suite (`npm run test:storage`) needs two more buckets with `test` in their
names and an R2 token that covers them ([manual-checks.md](manual-checks.md) §3).

A browser upload under CORS and playback from the real Worker are what the test console above
covers; the terminal tests cover the rest.
