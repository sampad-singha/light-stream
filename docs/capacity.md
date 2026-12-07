# Capacity sheet

Measured baselines (ADR 027 §5; how to run them: [load-testing.md](load-testing.md)). The first
run of each scenario is a **baseline, not a pass/fail gate**: re-run on staging, on its real
node types, before sizing production, and add a row for each run.

## Where these numbers come from

| | |
|---|---|
| Run | 2026-12-07, local load stack (`npm run load`), images as built from the Task 16 working tree |
| Machine | 8 logical CPUs, 7.8 GB RAM (Windows 11, Docker Desktop: 8 CPUs, 3.75 GB for every container) |
| Worker sizes | Docker limits on the worker container: `cpus` and `mem_limit`; one video at a time (`JOB_VIDEO_CONCURRENCY=1`), documents 4 at a time |
| Storage | MinIO on the same machine (no network latency to storage) |
| Encoding | profile v1: H.264 `veryfast`, ladder by source height (ADR 020), AAC audio, poster and thumbnail strip |

A laptop shares its CPUs with PostgreSQL, Redis, MinIO and the api, and has no network between
them: treat these as a lower bound on throughput per CPU and an upper bound on latency
per request, until staging confirms them.

## Video: minutes of video processed per hour, per worker size

_Running at the time of writing; the rows follow when each run ends._ One video at a time per
worker (renditions one after another: 1080p, 720p, 480p, 360p, then audio, poster, thumbnails).

| Source | Worker | Processing time | Realtime factor | Video minutes per hour |
|---|---|---|---|---|
| 2 h lecture, 1080p30 (2.17 GB) | 2 CPU, 2 GB | running: the 1080p rendition encodes at ~1.07× real time | | |
| 2 h lecture, 1080p30 | 4 CPU, 2 GB | queued | | |
| 1 h 4K HDR10, 2160p24 | 4 CPU, 2.5 GB | queued | | |

**A worker must encode the top rendition faster than half real time**: each rendition's
attempt is limited to 2 × the duration + 15 min (`TRANSCODE_TIMEOUT_*`, ADR 020), so a slower
worker never finishes long videos.

## API

Create-upload + the browser's PUT + complete, as Main and a browser make them (k6,
`npm run load -- api-uploads`, 3 min per row). Target: p95 < 300 ms at 50 API requests/s.

| Load | Worker | create-upload p50 / p95 / p99 | complete p50 / p95 / p99 | Uploads | Errors |
|---|---|---|---|---|---|
| 6 uploads/s = 12 req/s (5 min) | processing (2 CPU) | 20 / 54 / 144 ms | 22 / 56 / 132 ms | 1,800 | 0 |
| 25 uploads/s = 50 req/s | processing (2 CPU) | 37 / **701** / 1,426 ms | 39 / **1,045** / 2,085 ms | 4,473 | 0 (27 iterations not started in time) |
| 25 uploads/s = 50 req/s | stopped (diagnostic) | 21 / **447** / 1,265 ms | 23 / **528** / 1,901 ms | 4,475 | 0 |

**The target is missed at 50 req/s on this machine**, with or without processing beside it:
medians stay at 20–40 ms, but one request in twenty waits 0.5–1 s. At 12 req/s the p95 is
55 ms. Every container (api, PostgreSQL, MinIO, the worker, k6) shares the same 8 CPUs and one
Docker Desktop disk, where commit latency spikes are common; one api process serves all
requests. Measure it on staging, then profile the slow requests (traces, ADR 026) before
adding api replicas.

## Documents

300 PDFs of 2.1 MB, uploaded by 16 parallel clients (~13 per second); time from the first
upload to the last `ready` (`npm run load -- documents`).

| Worker | Documents per minute | Longest queue wait |
|---|---|---|
| 2 CPU, 2 GB | 529 | 12 s |
| 4 CPU, 2 GB | 568 | 11 s |

The document pipeline is I/O-bound (range reads, a server-side copy, small writes):
twice the CPUs adds 7 %. Its limit is the 4 jobs a worker runs at once
(`JOB_DOCUMENT_CONCURRENCY`); raise it, or add workers, for more.

## Webhooks

6 uploads/s for 5 minutes, three events each, to a fake Main on the host answering at once
(`npm run load -- webhooks`). Lag: Main receives it − the event's `occurredAt`. Target: < 10 s.

| Events | Per minute | Lag p50 / p95 / p99 / max | Outbox oldest due (max) | Duplicates |
|---|---|---|---|---|
| 5,400 | 1,073 | 0.55 / 1.0 / 1.1 / 2.8 s | < 1 s | 0 |

The lag is the dispatcher's polling (1 s busy interval, 2–5 s idle). One worker's dispatcher
kept up with room to spare: no due event waited longer than 1 s. Its ceiling wasn't measured.

## Edge (pending: needs the real edge)

| Measure | Target | Result |
|---|---|---|
| Cache hit rate after warm-up, many viewers on one video | > 95 % | pending ([manual-checks.md](manual-checks.md) §4) |
| Reads reaching R2 (MISS count, R2 Class B operations) | | pending |
