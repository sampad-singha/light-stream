# Storage providers

The service talks to object storage only through `StoragePort`. One S3-compatible adapter
serves every provider below. Switching providers changes **environment variables only**.

**Cloudflare R2 is the only production provider** (ADR 027 §4). MinIO is the S3-compatible
stand-in for local development, CI and the E2E suite. The S3 column shows that the adapter
stays provider-neutral; no check runs against AWS. The R2 release check (this contract suite
and one E2E flow on a real bucket) is described in [manual-checks.md](manual-checks.md) §3.

| Variable | MinIO (local) | Cloudflare R2 | AWS S3 |
|---|---|---|---|
| `STORAGE_ENDPOINT` | `http://localhost:9000` | `https://<account-id>.r2.cloudflarestorage.com` | unset |
| `STORAGE_REGION` | `us-east-1` | `auto` | the bucket's region, e.g. `eu-central-1` |
| `STORAGE_FORCE_PATH_STYLE` | `true` | `false` | `false` |
| `STORAGE_ACCESS_KEY_ID` / `STORAGE_SECRET_ACCESS_KEY` | `minioadmin` / `minioadmin` | R2 API token (S3 credentials) | IAM access key |
| `STORAGE_ORIGINALS_BUCKET` / `STORAGE_OUTPUTS_BUCKET` | `streaming-originals` / `streaming-outputs` | your buckets | your buckets |
| `STORAGE_PRESIGN_ENDPOINT` | only if browsers use another host | usually unset | usually unset |

**Uploads must reach the provider's own endpoint.** Presigned URLs are signed for
`STORAGE_PRESIGN_ENDPOINT` (or `STORAGE_ENDPOINT`). On R2 that is
`https://<account-id>.r2.cloudflarestorage.com`. Never a custom domain proxied by Cloudflare:
the proxy rejects request bodies over 100 MB on the Free and Pro plans, which breaks uploads
(ADR 016). Custom domains are for delivery only (Task 12).

The two bucket variables may name the same bucket. Keys carry `originals/` and `outputs/`
prefixes either way (ADR 012).

## Provisioning (R2 and S3)

The service never creates buckets. For each environment:

1. **Create the buckets** and keep them **private**. There is no public access; delivery goes
   through the edge verifier (Task 12).
2. **Allow browser uploads with CORS** on the originals bucket:

   ```json
   [{
     "AllowedOrigins": ["https://<your-lms-origin>"],
     "AllowedMethods": ["PUT"],
     "AllowedHeaders": ["content-type"],
     "MaxAgeSeconds": 3600
   }]
   ```

   That is the S3 format (AWS, the R2 dashboard). `wrangler r2 bucket cors set` wants
   Cloudflare's own format instead: [cloudflare-staging-setup.md](cloudflare-staging-setup.md) §2.
   `ETag` doesn't need to be exposed: the service completes multipart uploads from the parts
   list it reads from storage, never from what the browser reports.
3. **Give credentials only what they need.** On both buckets: object get, put, delete and list,
   plus the multipart operations (create, upload part, list parts, complete, abort, and list
   multipart uploads, which the expiry sweep uses to abort orphans). On each bucket: head
   bucket, which the readiness check uses.
4. **Abort incomplete multipart uploads with a lifecycle rule** on the originals bucket (below).
   Other lifecycle rules (cold storage for originals) come with Task 13.
5. **R2 only, optional:** the object-create event notification on `originals/`, with its
   queue and dead-letter queue, a backup trigger for uploads (`docs/object-events.md`).

## Lifecycle rule: abort incomplete multipart uploads

The service cleans up abandoned uploads itself: the expiry sweep aborts every multipart
upload for an expired session's key (ADR 016). A lifecycle rule is the **second safety net**
for anything the sweep never sees, such as an upload storage created just before a crash, for
a session that later completed. It lives in infrastructure config, not in app code.

Use **3–7 days** after initiation. That is longer than the 24 h session TTL, so the rule never
races a live upload. Use the same S3-style rule everywhere:

```json
{
  "Rules": [{
    "ID": "abort-incomplete-multipart-uploads",
    "Status": "Enabled",
    "Filter": { "Prefix": "originals/" },
    "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 }
  }]
}
```

- **AWS S3:** `aws s3api put-bucket-lifecycle-configuration --bucket <originals-bucket>
  --lifecycle-configuration file://lifecycle.json`. This replaces the bucket's whole lifecycle
  configuration, so merge in any rules it already has.
- **Cloudflare R2:** check the bucket's *Settings → Object Lifecycle Rules* in the dashboard.
  Cloudflare documents a default rule that aborts incomplete multipart uploads after 7 days.
  To set it explicitly: `npx wrangler r2 bucket lifecycle set <originals-bucket> --file
  lifecycle.json`, or `npx wrangler r2 bucket lifecycle add`. R2 marks lifecycle rules as beta.
- **MinIO (local dev):** nothing to do. MinIO removes stale incomplete uploads itself (server
  setting `api stale_uploads_expiry`, 24 h by default).

## Running the contract suite against a provider

```bash
STORAGE_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com \
STORAGE_REGION=auto STORAGE_FORCE_PATH_STYLE=false \
STORAGE_ACCESS_KEY_ID=... STORAGE_SECRET_ACCESS_KEY=... \
TEST_STORAGE_ORIGINALS_BUCKET=<name containing "test"> \
TEST_STORAGE_OUTPUTS_BUCKET=<name containing "test"> \
npm run test:storage
```

- The suite only writes under a unique `contract-…/` prefix and deletes it at the end.
- It refuses bucket names that don't contain `test`.
- If the credentials can't create buckets, create the two test buckets first.
- One test writes and deletes 1005 small objects, to check pagination and batch deletes.
