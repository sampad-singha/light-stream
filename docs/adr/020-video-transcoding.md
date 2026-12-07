# 020 — Video transcoding: encoding profile v1, fan-out jobs, disk admission

- Status: accepted
- Date: 2026-12-03
- Task: 9 (plan Task 9, README §5.2)
- Builds on: ADR 018 (job queue), ADR 019 (pipelines, checkpoints, permanent failures)

## Context

Task 8 validates and probes a video. Task 9 encodes it into a ladder of H.264 renditions
plus one audio track, ready for HLS packaging in Task 10. Encodes are long (up to 12 h),
CPU-bound and disk-hungry, and must survive dead workers, full disks and hung encoders.

## 1. Encoding profile v1

Profiles are **versioned config** (`src/config/encoding-profiles.ts`). `VIDEO_PROFILE_VERSION`
picks the one new videos get. The asset records it (`profileVersion`), and outputs go under
`outputs/{assetId}/v{version}/`. **A shipped profile never changes:** a new ladder, preset or
bitrate is a new version, so a re-encode never overwrites live files.

| | Profile v1 |
|---|---|
| Renditions | 1080p, 720p, 480p, 360p, **by the short side** (portrait gets the same ladder) |
| Size | Never larger than the source (no upscaling); aspect ratio kept; even sides. A source below every rung gets one rendition at its own size |
| Video | H.264 **High**, 8-bit **yuv420p**, preset **veryfast** |
| Rate control | Capped CRF: **CRF 23**; maxrate 1080p 5 Mbps, 720p 3 Mbps, 480p 1.5 Mbps, 360p 0.8 Mbps; bufsize = 2 × maxrate |
| Frame rate | The source's, **capped at 30**; constant frame rate output (a VFR phone recording becomes CFR) |
| Keyframes | **Every 2 s exactly**, aligned across renditions: `-force_key_frames expr:gte(t,n_forced*2)`, GOP = 2 s of frames, `-sc_threshold 0` (no scene-cut keyframes) |
| Audio | Encoded **once**, as its own track shared by every rendition: AAC-LC 128 kbps, stereo, 48 kHz. No audio stream: no audio track (not an error) |
| Rotation | Applied (FFmpeg's autorotate): phone videos come out upright, with no rotation metadata left |
| HDR / 10-bit | **Converted**, not rejected: PQ or HLG sources are tone-mapped to 8-bit SDR BT.709 with zscale (zimg) and Hable; other 10-bit sources are dithered to 8-bit |
| Segments | 6 s (Task 10), a multiple of the keyframe interval |

Each rendition records its **measured average and peak bitrate** for the master playlist. The
peak is the highest bits per second over any 6 s window (one HLS segment), counted from the
encoded packets. *(Changed by ADR 021 §3: both are now measured on the real HLS segments.)*

## 2. Jobs: fan-out and fan-in

The video pipeline is `validation → metadata_extraction → transcoding`. The **transcoding**
step plans the work and hands it to child jobs on the `video` queue:

| Job | Id | Runs |
|---|---|---|
| one per rendition | `job_…-1080p`, `job_…-720p`… | independently, each with its own retries |
| audio (when there is audio) | `job_…-audio` | independently |
| finalize | `job_…-finalize` | only once **every** child has succeeded |

- **The port's new `enqueueFlow`** does this: BullMQ flows, with the parent waiting for its
  children.
- **When a child fails for good,** its finalize job fails too (`failParentOnFailure`). The
  child's failure handler fails the processing job and the asset, database first.
- **The other children** see the finished job when they start, and do nothing.
- **Each child is a row in `processing_tasks`:** status, attempts, progress, what to produce
  (`spec`) and what was produced (`result`). The rows are committed **before** the jobs are
  enqueued, so a child never starts without its row. The step is idempotent (same ids).
- **The main job's handler returns `handed_off`:** the processing job stays `running`.
- **Finalize carries on the job's checkpointed steps:** `renditions_recorded` now (the
  renditions' facts into the asset's metadata, progress 100); HLS packaging, thumbnails and
  `ready` in Task 10.
- **Video is not registered in production yet.** It would end with assets that can never
  become `ready`, so it joins once Task 10 makes them playable. *(Task 10 replaced this
  with the `PIPELINE_VIDEO_ENABLED` switch, off by default: ADR 021 §8.)*

## 3. Timeouts and the stall watchdog

- **Per child job:** `duration × 2 + 15 min`, at least 30 min, at most 12 h (`TRANSCODE_TIMEOUT_*`).
  `JobToEnqueue.timeoutMs` carries it, replacing the queue's own timeout.
- **Stall watchdog:** FFmpeg writes its position (`-progress pipe:1`). If it doesn't advance
  for `FFMPEG_STALL_TIMEOUT` (10 min), the process is killed and the attempt fails with
  `TRANSCODE_STALLED`, which is **transient** and retried.

## 4. Source input and workspaces

- **Each child downloads the original** (a streamed GET) into its own workspace under
  `WORKER_TEMP_DIR`, and encodes from that local file. It never reads over a presigned URL.
- **Each rendition is uploaded** to `outputs/{id}/v1/{rendition}/video.mp4` as soon as it is
  done; the audio goes to `outputs/{id}/v1/audio/audio.m4a`. Task 10 packages them.
  *(Changed by ADR 021 §1: each job now packages its own rendition as HLS and uploads only
  the segments and playlist; no MP4 is stored.)*
- **The workspace is deleted in `finally`.**
- **Startup sweep:** workspaces are named `{host}.{pid}.{job}`, and on startup the worker
  removes those whose process is no longer running on this host. `WORKER_TEMP_DIR` must not
  be shared between worker instances.

## 5. Disk admission

- **A child starts only with enough free disk** on the workspace volume: source size × 2 +
  5 GiB (`VIDEO_DISK_SOURCE_FACTOR`, `VIDEO_DISK_HEADROOM`).
- **Otherwise the job goes back to the queue,** without using an attempt. It is retried after
  2 min ± jitter (`VIDEO_DISK_RETRY_DELAY`).
  - **How:** the consumer throws `JobDeferral`, and the BullMQ adapter moves the job to
    delayed and throws BullMQ's `DelayedError`.
  - **Tracking:** the task records when it first waited.
- **After 6 h of waiting in total** (`VIDEO_DISK_MAX_WAIT`), the job fails for good with
  `INSUFFICIENT_WORKER_DISK`.
  - An `ALERT insufficient worker disk` line is logged at error, with its metric and alert
    rule (`streaming_worker_disk_insufficient_total`, ADR 026).
- **Sizing:** video workers need **at least 60 GB** of disk for the 20 GB upload limit
  (20 × 2 + 5, plus the system and margin).
- **Concurrency 1 per video worker** keeps the check honest: one encode's disk at a time.

## 6. Limits (permanent: first attempt)

| Code | When |
|---|---|
| `DURATION_TOO_LONG` | Longer than `VIDEO_MAX_DURATION` (6 h) |
| `RESOLUTION_TOO_HIGH` | Above 4K, 3840 × 2160 in either orientation (`VIDEO_MAX_LONG_SIDE`, `VIDEO_MAX_SHORT_SIDE`). 4K and below is downscaled to the ladder |
| `CORRUPT_FILE` | No video stream, no readable duration, or ffprobe/FFmpeg can't read it (also mid-encode) |

## 7. Progress

- **Written at most every 10 s, and only when the percentage changed**
  (`PROGRESS_WRITE_INTERVAL`).
- **Rendition progress** comes from FFmpeg's position over the source duration, onto the
  task row.
- **The job's progress** is the average over its renditions, **weighted by output pixels**.
  The audio doesn't count. It is computed in one SQL statement, so parallel children never
  overwrite each other.
- **The same progress feeds the stall watchdog.**
- **No outbox events for progress.** Webhooks only on stage changes (Task 11).

## 8. FFmpeg build

- **The worker's startup check** requires:
  - `ffprobe` and `ffmpeg` to run
  - the filters `zscale` (zimg), `tonemap`, `fps` and `scale`
  - the encoders `libx264` and `aac`

  If anything is missing, readiness answers 503.
- **Verified builds:** both the pinned image `mwader/static-ffmpeg:9.1` and the local Gyan
  9.1 build have all of it.

## Tests

- **Unit:**
  - rendition planning: ladders for landscape, 720p, portrait and odd sizes; even sides; no
    upscale; the fallback for tiny sources
  - output frame rate
  - the FFmpeg arguments: High, capped CRF, keyframe flags, GOP for fractional rates, tone
    mapping, BT.709 tags
  - the AAC arguments
  - bitrate windows: average, peak, a partial last window, B-frame order
  - probe colour, bit depth and pixel aspect
  - the timeout formula
  - progress throttling
  - the task entity
  - workspaces: open, clean reopen, a sweep of dead processes only
  - config
- **Integration** (generated clips, real FFmpeg, MinIO, BullMQ):
  - **1080p landscape:** four renditions plus audio, each H.264 High yuv420p at 25 fps with
    keyframes at 0, 2 and 4 s; video-only files; AAC-LC stereo 48 kHz; bitrates measured;
    every workspace gone
  - **a 720p 60 fps source:** only 720p, 480p and 360p, at 30 fps
  - **a phone video with rotation:** upright 720 × 1280, 480 × 854 and 360 × 640 renditions,
    with no rotation left
  - **HDR 10-bit PQ:** 8-bit yuv420p tagged BT.709
  - **no audio:** no audio task, and success
  - **over the duration limit, above 4K:** fail on the first attempt
  - **short disk:** the job goes back to the queue with no attempt used, then runs
  - **too long without disk:** `INSUFFICIENT_WORKER_DISK`, with the alert logged
  - **a worker process killed while encoding 480p:** only 480p reruns (attempts 2, stalled
    once), the others keep attempts 1, and finalize runs after the last child; the sweep
    removes the dead process's workspace
  - **a hung FFmpeg** (an input that never arrives) is killed by the watchdog within
    seconds, as `TRANSCODE_STALLED`, not permanent
