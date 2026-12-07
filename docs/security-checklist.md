# Security checklist, per release

The manual part of the security review (ADR 027 §5): README §8 "Secure", item by item, for the
build that is about to ship. Copy the table under "Releases", tick each item, and keep it
with the release. An item that can't be ticked stops the release, or gets a written exception.

## The items

| # | Item | How to check |
|---|---|---|
| 1 | **Storage is private** | R2: both buckets have public access off and no `r2.dev` URL; no custom domain points straight at a bucket (only the Worker reads them) |
| 2 | **Upload URLs are short-lived** | Production `UPLOAD_URL_TTL_SECONDS` ≤ 3600; `test/security.int-spec.ts` passed on the release commit |
| 3 | **Every segment is token-checked** | The edge live check passed on staging with this Worker version ([manual-checks.md](manual-checks.md) §2); the Worker in production has the current `DELIVERY_KEYS` and no route bypasses it |
| 4 | **File types are verified from the bytes** | `flows.e2e-spec.ts` "a disguised file" passed (nightly); the allowed types per asset type (`UPLOAD_*_CONTENT_TYPES`) are the ones Main agreed |
| 5 | **Every internal route needs a token** | `test/security.int-spec.ts` passed; no new `@Public()` beyond the health probes (`git grep '@Public()'`) |
| 6 | **No storage credential reaches a client** | `security.e2e-spec.ts` passed; spot check: one upload response and one asset response from staging show no key, bucket or credential |
| 7 | **Webhook signatures are verified** | Main verifies every webhook (raw body, key id, 5 min drift) and rejects unsigned calls; the signing secret is in the secret store, not in git |
| 8 | **Secrets** | Every secret (`WEBHOOK_SIGNING_SECRET`, `DELIVERY_SIGNING_SECRET`, `METRICS_BEARER_TOKEN`, Cloudflare tokens, R2 keys, DB and Redis passwords) is in the secret store, ≥ 32 random bytes where it is ours; the gitleaks job passed; rotations due are done |
| 9 | **Service tokens** | Main signs with a key whose public half is in `SERVICE_AUTH_CURRENT_PUBLIC_KEY`; the previous key is removed once the rotation is over; admin scope (`streaming:admin`) only for the admin backend |
| 10 | **Images** | The `images` job (Trivy) passed on the release commit; the deployment runs them as [security.md](security.md) says (non-root, read-only, no capabilities) |
| 11 | **Network** | Egress limited as in [security.md](security.md); the health ports (`/metrics`) reachable from the monitoring network only |
| 12 | **Dependencies** | The `security` job (`npm audit`) passed; nothing waiting on a high or critical advisory |
| 13 | **Logs** | A sample of production logs shows no token, signature, presigned query or secret (`redact.ts`) |

## Releases

| Release | Date | Checked by | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | Exceptions |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| _(first production release)_ | | | | | | | | | | | | | | | | |
