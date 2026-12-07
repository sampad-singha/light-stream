# Security: automated checks and runtime hardening

What CI checks on every PR, how the images must run in production, and where the manual
release checklist is. Decisions: [ADR 027](adr/027-e2e-failure-testing-and-hardening.md) §5–6.

## Checked on every PR

| Check | Where | Fails on |
|---|---|---|
| Dependency audit, service and edge Worker | `ci.yml`, job `security`: `npm audit --audit-level=high` | a high or critical advisory, dev dependencies included |
| Secrets scan over the whole git history | job `security`: gitleaks (`.gitleaks.toml`) | any secret not on the allowlist |
| Image scan of the api and worker images | job `images`: Trivy, `HIGH,CRITICAL`, fixed findings only | a fixable high or critical finding |
| Every route needs a service token | `test/security.int-spec.ts` (`npm run test:int`) | a route (health probes aside) answering anything but 401 without a token, with a malformed, Basic or expired one; anything but 403 without `streaming:internal`; an admin route without `streaming:admin` |
| Every route is in the contract | same test | a served route not in `docs/openapi.json`, or the reverse |
| Presigned upload URLs are short-lived and scoped | same test, and `test/e2e/security.e2e-spec.ts` | an expiry above `UPLOAD_URL_TTL_SECONDS`; a URL naming anything but the session's object; a URL that works for another key, another size or another method; any extra query parameter |
| Nothing secret leaves the service | `test/e2e/security.e2e-spec.ts` (PR tier of the E2E suite) | any API response (errors included) or webhook holding a bucket name, an object key, a storage endpoint, a presigned query outside upload instructions, the storage credential, the webhook or delivery secret, the Cloudflare token, a database or Redis URL, or a stack trace |

The allowlist in `.gitleaks.toml` names each test-only value or file. **Never allowlist a real
secret**: take it out of the code and rotate it.

The secret scan runs on the history only (what is committed). The git-ignored `.keys/` and
`.env` stay on developer machines and never enter an image (`.dockerignore`).

## The images

- `npm audit` covers what ships: the runtime images contain only the production dependencies
  (`npm prune --omit=dev`), without npm or corepack, with the base image's OS security updates
  applied (refreshed daily in CI through `OS_UPDATES_STAMP`).
- The code belongs to root and is read-only to the process, which runs as **uid 1000**.

### Run them like this (production)

| Setting | api | worker |
|---|---|---|
| User | `runAsUser: 1000`, `runAsGroup: 1000`, `runAsNonRoot: true` | same |
| Root filesystem | `readOnlyRootFilesystem: true` | same |
| Writable mounts | `/tmp` (emptyDir, ~64 MiB) | `/tmp` (~64 MiB) and **`/work`** (`WORKER_TEMP_DIR`): an emptyDir sized for the largest source (2 × source + `VIDEO_DISK_HEADROOM`, ADR 020) |
| Capabilities | `drop: [ALL]` | same |
| Privilege escalation | `allowPrivilegeEscalation: false` | same |
| Seccomp | `RuntimeDefault` | same |

Kubernetes, the worker (the api is the same without `/work`):

```yaml
securityContext:            # pod
  runAsUser: 1000
  runAsGroup: 1000
  runAsNonRoot: true
  fsGroup: 1000
  seccompProfile: { type: RuntimeDefault }
containers:
  - name: worker
    image: …/streaming-worker:<tag>
    securityContext:
      readOnlyRootFilesystem: true
      allowPrivilegeEscalation: false
      capabilities: { drop: [ALL] }
    volumeMounts:
      - { name: tmp, mountPath: /tmp }
      - { name: work, mountPath: /work }
volumes:
  - { name: tmp, emptyDir: { sizeLimit: 64Mi } }
  - { name: work, emptyDir: { sizeLimit: 60Gi } }   # the largest source × 2 + headroom
```

The E2E stack runs the images exactly this way (`docker-compose.e2e.yml`, `x-hardened`), so
every E2E run proves that nothing writes elsewhere.

### Network egress

Allow only these destinations; deny everything else. Ingress: Main to `API_PORT`, the
monitoring network to the health ports ([observability.md](observability.md)).

| Destination | api | worker | Why |
|---|---|---|---|
| PostgreSQL | ✓ | ✓ | the source of truth |
| Redis | ✓ | ✓ | the job queues |
| Storage (the R2 S3 endpoint) | ✓ | ✓ | HEAD and multipart on completion; downloads, uploads and copies in processing |
| Main's webhook URL (`WEBHOOK_URL`) | | ✓ | the outbox dispatcher runs in the worker |
| Cloudflare API (`api.cloudflare.com`) | ✓ (KV deny list) | ✓ (queue pull, KV deny list, DLQ depth) | only when `EDGE_DENY_LIST=cloudflare-kv` / `OBJECT_EVENTS_SOURCE=cloudflare-queue` / `CLOUDFLARE_DLQ_QUEUE_ID` are set |
| The OpenTelemetry Collector | ✓ | ✓ | only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set |
| DNS | ✓ | ✓ | |

The answer for Task 16 named storage, DB and Redis for the worker; the worker also needs
Main's webhook endpoint and, when configured, the Cloudflare API and the collector, or
webhooks, object events and telemetry stop. R2 and Cloudflare are addressed by name: a plain
Kubernetes NetworkPolicy matches IP ranges only, so use an egress gateway or a CNI with DNS
policies (e.g. Cilium `toFQDNs`) for them, and IP rules for the in-cluster PostgreSQL and Redis.

## Per release

Tick [security-checklist.md](security-checklist.md) for each release.

An **external penetration test** of the whole platform (Main, Streaming and the edge) is
recommended once before the public launch. It is not part of this service's tasks (PROJECT.md).
