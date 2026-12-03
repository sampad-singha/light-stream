# Processing pipelines (operations)

Every upload is checked against its real bytes before anything is delivered. Documents,
images and generic files then become `ready`. Decisions:
[ADR 019](adr/019-validation-and-metadata-pipelines.md); the job queue under it:
[docs/job-queue.md](job-queue.md).

## FFmpeg is required on the worker

FFmpeg is installed, never bundled through npm. The worker checks `ffprobe -version` at
startup, and its readiness (`/health/ready`) answers **503 with `ffprobe: down`** while
ffprobe is missing or failing.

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
| video | validation → metadata_extraction | Not consumed in production until Task 9 (transcoding); video jobs wait |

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

Anything else (storage, database, network, a missing tool, a timeout) is retried with
backoff. After the last attempt it fails with `PROCESSING_FAILED`, `PROCESSING_TIMEOUT` or
`PROCESSING_INTERRUPTED` (ADR 018).

## Logs worth knowing

- `Asset … was declared image/jpeg but is image/png; using image/png` (info): the declared
  type was wrong, but the real one is allowed.
- `Job … rejected the file with TYPE_NOT_ALLOWED …` (warn): a permanent rejection.
- `ffprobe is not usable (…); the worker reports not ready until it is` (error): install
  FFmpeg, or fix `FFPROBE_PATH`.
