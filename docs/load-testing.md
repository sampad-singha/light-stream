# Load testing

How to measure the service's capacity. Results and the capacity sheet:
[capacity.md](capacity.md). Decisions: [ADR 027](adr/027-e2e-failure-testing-and-hardening.md) §5.

**Local or staging only, never production.** Each scenario's first run is a recorded
baseline, not a pass/fail gate; later runs compare against it.

## The load stack

`npm run load -- <scenario>` (`ops/load/run.ts`) starts its own Compose project,
`light-stream-load`: the E2E stack (`docker-compose.e2e.yml`, the built images, hardened) with
`ops/load/docker-compose.load.yml` on top, which restores the production timings (sessions,
retries, backoff, multipart 64 MiB parts, `VIDEO_DISK_HEADROOM` 5 GiB) and limits the worker
to a **size**: `--sizes 2:2g,4:2g` means 2 CPUs and 2 GB, then 4 CPUs and 2 GB. It removes the
stack at the end (`--keep` keeps it; `npm run load -- down` removes it). It uses the E2E ports,
so it can't run while the E2E suite does.

HTTP load comes from **k6** (`grafana/k6` in a container on the stack's network; scripts in
`ops/load/k6/`). Processing throughput is measured by the runner itself, through the API.
Raw results: `ops/load/results/` (git-ignored); copy the numbers into capacity.md.

## Scenarios

| Scenario | Command | Measures | Target |
|---|---|---|---|
| API | `npm run load -- api-uploads --rate 25 --duration 3m` | create-upload and complete latency: RATE uploads/s = 2 × RATE API requests/s (25 → 50 req/s), each with the browser's PUT | p95 < 300 ms at 50 req/s |
| Documents | `npm run load -- documents --count 300 --sizes 2:2g,4:2g` | 300 PDFs (~2 MB) uploaded by 16 parallel clients: documents processed per minute per worker size, the longest queue wait (`/admin/queues`) | baseline |
| Webhooks | `npm run load -- webhooks --rate 6 --duration 5m` | ~1,000 events/min (6 uploads/s × 3 events) to a fake Main on the host: delivery lag (received − `occurredAt`), the outbox gauge | lag < 10 s |
| 2 h lecture | `npm run load -- video --source lecture-2h-1080p --sizes 2:2g,4:2g` | end-to-end processing time per worker size, realtime factor, video minutes per hour | baseline |
| 1 h 4K HDR | `npm run load -- video --source uhd-hdr-1h --sizes 4:2560m` | the same for a 4K HDR10 (PQ, BT.2020, 10-bit HEVC) source, tone-mapped to SDR | baseline |
| Edge | `ops/load/k6/edge-viewers.js` against the **real** edge | cache hit rate after warm-up, reads reaching R2 | hit rate > 95 % (pending: [manual-checks.md](manual-checks.md) §4) |

The sample videos are generated once and cached in `node_modules/.cache/load-media`: a
10-minute (lecture) or 5-minute (4K) chunk from FFmpeg's sources, looped to full length by
stream copy, so generation takes minutes, not hours. The lecture is a still slide with a small
moving "speaker" (low motion, like a real lecture): 1080p30 H.264 at 4 Mbit/s with AAC, about
3.6 GB for 2 h. The 4K source is FFmpeg's moving test pattern (high motion, a worst case):
2160p24 HEVC Main 10 at 12 Mbit/s, PQ and BT.2020 (HDR10), about 5.4 GB for 1 h. The worker
needs 2 × the source + `VIDEO_DISK_HEADROOM` (5 GiB) free on `/work`.

## Reading the results

- **Video minutes per hour** = source minutes × 3600 / processing seconds: what one worker of
  that size processes in an hour, renditions, audio, poster and thumbnails included.
- **Processing time** runs from the complete call to `ready`, so it includes queueing, the
  source download per rendition, encoding, packaging and the uploads.
- On staging, run the same commands against staging's URLs instead of the local stack (the k6
  scripts take `API_URL` and `SERVICE_TOKEN`), with staging's own worker sizes.
