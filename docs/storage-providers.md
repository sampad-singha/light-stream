# Storage providers

The service talks to object storage only through `StoragePort`. One S3-compatible adapter
serves every provider below. Switching providers changes **environment variables only**.

| Variable | MinIO (local) | Cloudflare R2 | AWS S3 |
|---|---|---|---|
| `STORAGE_ENDPOINT` | `http://localhost:9000` | `https://<account-id>.r2.cloudflarestorage.com` | unset |
| `STORAGE_REGION` | `us-east-1` | `auto` | the bucket's region, e.g. `eu-central-1` |
| `STORAGE_FORCE_PATH_STYLE` | `true` | `false` | `false` |
| `STORAGE_ACCESS_KEY_ID` / `STORAGE_SECRET_ACCESS_KEY` | `minioadmin` / `minioadmin` | R2 API token (S3 credentials) | IAM access key |
| `STORAGE_ORIGINALS_BUCKET` / `STORAGE_OUTPUTS_BUCKET` | `streaming-originals` / `streaming-outputs` | your buckets | your buckets |
| `STORAGE_PRESIGN_ENDPOINT` | only if browsers use another host | usually unset | usually unset |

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

   `ETag` doesn't need to be exposed: the service completes multipart uploads from the parts
   list it reads from storage, never from what the browser reports.
3. **Give credentials only what they need.** On both buckets: object get, put, delete and list,
   plus the multipart operations (create, upload part, list parts, complete, abort). On each
   bucket: head bucket, which the readiness check uses.
4. **Lifecycle rules** (abort incomplete multipart uploads, optional cold storage for
   originals) are infrastructure config, documented in Task 13.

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
