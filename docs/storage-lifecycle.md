# Storage lifecycle rules

Two rules per environment, set on the buckets as **provider configuration, not app code**
([ADR 024](adr/024-references-deletion-and-lifecycle.md)):

| Rule | Where | Why |
|---|---|---|
| Abort incomplete multipart uploads after **3 days** | both buckets, every prefix | Parts of an abandoned upload cost storage and are invisible. The service aborts them when an upload session expires (24 h) or its asset is deleted; this is the backstop. |
| Move to infrequent-access storage after **30 days** | originals bucket, prefix **`originals/video/`** only | Video originals are large and read again only for a re-encode. Every other original (documents, images, files) stays in standard storage. |

Originals are laid out as `originals/{assetType}/{assetId}/source` (README §11), so one prefix
picks out the video originals. Outputs are never transitioned: the edge reads them.

**Cost of infrequent access:** reading an object back costs a retrieval fee per GB, and objects
are billed for at least 30 days. A **re-encode** (a new encoding profile, an admin retry of an
old video) reads the whole original, so it incurs that fee. Deleting an asset early still
pays the 30-day minimum.

## Cloudflare R2

Infrequent Access must be available on the account's plan. With `wrangler` (from
`edge/cloudflare-worker`, or `npx wrangler` anywhere after `npx wrangler login`):

```bash
# Originals bucket: abort stale multipart uploads, and video originals to Infrequent Access.
npx wrangler r2 bucket lifecycle add streaming-originals-prod abort-multipart "" --abort-multipart-days 3
npx wrangler r2 bucket lifecycle add streaming-originals-prod video-originals-ia originals/video/ --ia-transition-days 30

# Outputs bucket: only the multipart rule.
npx wrangler r2 bucket lifecycle add streaming-outputs-prod abort-multipart "" --abort-multipart-days 3

# Check
npx wrangler r2 bucket lifecycle list streaming-originals-prod
```

- R2 buckets come with a default rule that aborts multipart uploads after 7 days; the
  3-day rule is stricter. Remove the default one if you want only ours
  (`npx wrangler r2 bucket lifecycle remove <bucket> <rule-name>`).
- If Infrequent Access isn't available, leave the second rule out: everything stays in
  standard storage, which is correct, only dearer.

## Amazon S3

`lifecycle-originals.json`:

```json
{
  "Rules": [
    {
      "ID": "abort-incomplete-multipart",
      "Filter": { "Prefix": "" },
      "Status": "Enabled",
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 3 }
    },
    {
      "ID": "video-originals-to-standard-ia",
      "Filter": { "Prefix": "originals/video/" },
      "Status": "Enabled",
      "Transitions": [{ "Days": 30, "StorageClass": "STANDARD_IA" }]
    }
  ]
}
```

`lifecycle-outputs.json`: the first rule only.

```bash
aws s3api put-bucket-lifecycle-configuration --bucket streaming-originals-prod \
  --lifecycle-configuration file://lifecycle-originals.json
aws s3api put-bucket-lifecycle-configuration --bucket streaming-outputs-prod \
  --lifecycle-configuration file://lifecycle-outputs.json
aws s3api get-bucket-lifecycle-configuration --bucket streaming-originals-prod
```

Standard-IA also bills objects under 128 KB as 128 KB; video originals are far larger.

## Local development (MinIO)

No rules: the dev and test buckets are emptied by hand or by the tests. The service's own
cleanup (expired sessions, deletions) works the same everywhere.

## Moving existing originals

Originals uploaded before Task 13 are at `originals/{assetId}/source`, outside the
`originals/video/` prefix. Move them once per environment:

```bash
npm run storage:relocate               # lists what would move
npm run storage:relocate -- --apply    # moves settled assets (ready, failed, expired)
```

Assets that were uploading or processing are left at the old key (the service still reads it
from the upload session); run the command again later to move them.
