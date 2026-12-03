# Processing pipelines (operations)

Every upload is checked against its real bytes before anything is delivered. Documents,
images and generic files then become `ready`. Decisions:
[ADR 019](adr/019-validation-and-metadata-pipelines.md); the job queue under it:
[docs/job-queue.md](job-queue.md).

## FFmpeg is required on the worker

FFmpeg is installed, never bundled through npm. The worker checks at startup that `ffprobe`
and `ffmpeg` run and that the build has what encoding needs: the filters `zscale` (the zimg
library, for HDR tone mapping), `tonemap`, `fps` and `scale`, and the encoders `libx264` and
`aac`. Its readiness (`/health/ready`) answers **503 with `ffmpeg: down`** until they do.

| Where | How |
|---|---|
| Worker image | `docker build --target worker .`: copies the static FFmpeg 9.1 build `mwader/static-ffmpeg`, **pinned by digest** in the `Dockerfile` (`FFMPEG_IMAGE`) |
| CI | `.github/workflows/ci.yml` copies the same binaries out of that image |
| Local dev, Windows | `winget install ffmpeg`, then open a new terminal (the installer updates `PATH`) |
| Local dev, macOS / Linux | `brew install ffmpeg` / the distribution's `ffmpeg` package |

`FFMPEG_PATH` and `FFPROBE_PATH` point elsewhere when the tools aren't on `PATH`. To upgrade
FFmpeg, change the version and the digest in the `Dockerfile` and the CI workflow together.

The api doesn't need FFmpeg and doesn't check for it.

## What each pipeline does

| Pipeline | Steps | Result |
|---|---|---|
| document (PDF, DOCX, PPTX) | validation → metadata_extraction → publishing → finalizing | `ready`; the file at `outputs/{assetId}/file/{name}` |
| image (JPEG, PNG, WebP) | validation → metadata_extraction → image_variants → publishing → finalizing | `ready`; `outputs/{assetId}/images/original.{ext}`, plus WebP variants when on |
| file (ZIP, CSV, TXT, XLSX, JSON) | validation → metadata_extraction → content_scan → publishing → finalizing | `ready`; the file at `outputs/{assetId}/file/{name}`, a ZIP never extracted |
| video | validation → metadata_extraction → transcoding, then one child job per rendition and one for audio, then finalize (renditions_recorded) | Renditions at `outputs/{assetId}/v1/{rendition}/video.mp4`, audio at `outputs/{assetId}/v1/audio/audio.m4a` (ADR 020). Not consumed in production until Task 10 makes videos playable; video jobs wait |

Each step is checkpointed: a retry, or another worker after a crash, resumes at the first
step not done.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `UPLOAD_*_CONTENT_TYPES` | see `.env.example` | Allowlists, checked against the **real** type (and the declared one at upload). Files: `application/zip,text/csv,text/plain,<xlsx>,application/json` |
| `UPLOAD_*_MAX_SIZE` | video 20 GiB, document 200 MiB, image 50 MiB, file 2 GiB | Checked again on the stored object. Document, image and file are capped at 5 GiB (one server-side copy) |
| `VALIDATION_HEAD_SIZE` | `64KiB` | Read from the start of a file to detect its type |
| `VALIDATION_ZIP_MAX_DIRECTORY_SIZE` | `16MiB` | Largest ZIP central directory read; beyond it the file is `CORRUPT_FILE` |
| `VALIDATION_ZIP_MAX_ENTRIES` | `65535` | Most entries a ZIP may have |
| `IMAGE_MAX_PIXELS` | `50000000` | Larger images fail with `IMAGE_DIMENSIONS_TOO_LARGE` |
| `IMAGE_VARIANTS_ENABLED` | `false` | Resized WebP copies |
| `IMAGE_VARIANT_WIDTHS` | `320,640,1280` | Widths above the image's own are skipped |
| `IMAGE_VARIANT_QUALITY` | `80` | WebP quality, 1–100 |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | Found on `PATH` by default |
| `FFMPEG_STALL_TIMEOUT` | `10m` | An encode with no progress this long is killed (`TRANSCODE_STALLED`, retried) |
| `VIDEO_PROFILE_VERSION` | `1` | The encoding profile new videos get (`src/config/encoding-profiles.ts`) |
| `VIDEO_MAX_DURATION` | `6h` | Longer videos fail with `DURATION_TOO_LONG` |
| `VIDEO_MAX_LONG_SIDE` / `VIDEO_MAX_SHORT_SIDE` | `3840` / `2160` | Larger sources fail with `RESOLUTION_TOO_HIGH` |
| `TRANSCODE_TIMEOUT_FACTOR` / `_EXTRA` / `_MIN` / `_MAX` | `2` / `15m` / `30m` / `12h` | Each rendition or audio job's timeout |
| `WORKER_TEMP_DIR` | the OS temp dir + `light-stream-work` | Job workspaces; one per worker, never shared |
| `VIDEO_DISK_SOURCE_FACTOR` / `VIDEO_DISK_HEADROOM` | `2` / `5GiB` | Free disk a video job needs: source × factor + headroom |
| `VIDEO_DISK_RETRY_DELAY` / `VIDEO_DISK_MAX_WAIT` | `2m` / `6h` | Re-check delay while short of disk; total wait before `INSUFFICIENT_WORKER_DISK` |
| `PROGRESS_WRITE_INTERVAL` | `10s` | Progress goes to the database at most this often |

## Video workers

- **Disk:** a rendition or audio job starts only with **source size × 2 + 5 GiB** free on
  `WORKER_TEMP_DIR`.
  - Otherwise it goes back to the queue (no attempt used) and is retried every ~2 min.
  - After 6 h of that it fails with `INSUFFICIENT_WORKER_DISK`, and the worker logs
    `ALERT insufficient worker disk` at error. **Alert on that line** until Task 15 adds metrics.
  - **Give video workers at least 60 GB of disk** for the 20 GB upload limit.
- **`WORKER_TEMP_DIR` per worker:**
  - Each job downloads the original there, encodes, uploads, and deletes its workspace.
  - On startup the worker removes workspaces that stopped processes left behind.
  - **Never share the directory between worker instances.**
- **CPU:** `JOB_VIDEO_CONCURRENCY=1`, because FFmpeg uses every core. Scale video by adding
  workers: each rendition is its own job, so a video's renditions encode in parallel across
  workers.
- **Timeouts:** each rendition gets `duration × 2 + 15 min` (30 min to 12 h). An encode with
  no progress for 10 min (`FFMPEG_STALL_TIMEOUT`) is killed and retried.

## Error codes on failed assets

These fail **on the first attempt**: the file itself is the problem, and retrying can't help.

| Code | Meaning |
|---|---|
| `TYPE_NOT_ALLOWED` | The real type isn't allowed for the asset type (e.g. an executable renamed to `.pdf`) |
| `UNSUPPORTED_FILE_TYPE` | The bytes match no known format, or a video has no video stream |
| `MACRO_ENABLED_DOCUMENT` | An Office file with VBA macros |
| `CORRUPT_FILE` | A known format that can't be read: a damaged ZIP directory, image header or video |
| `IMAGE_DIMENSIONS_TOO_LARGE` | More pixels than `IMAGE_MAX_PIXELS` |
| `SIZE_MISMATCH` | Storage holds another size than the upload verified (the object was replaced) |
| `FILE_TOO_LARGE` | Over the asset type's size limit |
| `DURATION_TOO_LONG` | A video longer than `VIDEO_MAX_DURATION` |
| `RESOLUTION_TOO_HIGH` | A video above 4K (either orientation) |
| `INSUFFICIENT_WORKER_DISK` | No worker had the disk for a video for 6 h: an infrastructure problem, alerted |

Anything else (storage, database, network, a missing tool, a timeout, a stalled encoder) is
retried with backoff. After the last attempt it fails with `PROCESSING_FAILED`,
`PROCESSING_TIMEOUT`, `PROCESSING_INTERRUPTED` (ADR 018) or `TRANSCODE_STALLED` (ADR 020).

## Logs worth knowing

- `Asset … was declared image/jpeg but is image/png; using image/png` (info): the declared
  type was wrong, but the real one is allowed.
- `Job … rejected the file with TYPE_NOT_ALLOWED …` (warn): a permanent rejection.
- `ffprobe is not usable (…); the worker reports not ready until it is` (error): install
  FFmpeg, or fix `FFPROBE_PATH`.
