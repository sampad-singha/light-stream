# 019 — Validation and metadata pipelines

- Status: accepted
- Date: 2026-12-02
- Task: 8 (plan Task 8, README §5.2)
- Builds on: ADR 012 (key layout: originals are never served), ADR 016 (uploads), ADR 018 (job queue)

## Context

Since Task 7, a confirmed upload leaves a `queued` processing job, but nothing runs it.
Task 8 checks every file against its real bytes and brings documents, images and generic
files to `ready`. Video gets validation and metadata now; transcoding follows in Task 9.

## 1. Permanent and transient failures

Some failures can't be fixed by retrying, because the file itself is the problem.

| Kind | Codes | Behaviour |
|---|---|---|
| **Permanent** | `UNSUPPORTED_FILE_TYPE`, `TYPE_NOT_ALLOWED`, `SIZE_MISMATCH`, `FILE_TOO_LARGE`, `CORRUPT_FILE`, `MACRO_ENABLED_DOCUMENT`, `IMAGE_DIMENSIONS_TOO_LARGE` | The job fails **on that attempt**, with no retries. |
| **Transient** | storage or database errors, timeouts, **anything unknown** | Normal retries (ADR 018). |

- **Marking an error permanent:** the error declares `readonly permanent = true` (an optional
  field on `DomainError`). `isPermanentFailure()` in `src/common/jobs/` reads it.
- **How the queue honours it:** the BullMQ adapter reports the failure as final, then throws
  BullMQ's `UnrecoverableError`, which BullMQ never retries. Pipelines never see BullMQ.
- **What happens next** is the same as for any final failure: the job and the asset become
  `failed` with the errorCode, and the outbox records `asset.processing.failed`.
- **Logging:** a permanent failure is logged at warn ("rejected the file"). It is not
  something operators fix.

## 2. Pipelines: steps with checkpoints

A pipeline is a list of steps. `PipelineRunner` runs them in order, and each completed step
is checkpointed on the `ProcessingJob`. A retry skips the steps that are done, so after a
failure or a dead worker the work resumes where it stopped.

- **Atomic per step:** a step does its outside work first (storage, tools). It then returns
  a *commit*: its database changes, applied in the transaction that records its checkpoint.
  Either both commit or neither does.
- **Fresh state:** the commit gets the asset freshly loaded inside that transaction, never a
  copy loaded before slow work.
- **Repeatable storage writes:** a crash before the commit runs the step again, so whatever
  a step writes to storage must be safe to write twice (copies and variants overwrite).

| Pipeline | Steps |
|---|---|
| document | validation → metadata_extraction → publishing → finalizing |
| image | validation → metadata_extraction → image_variants → publishing → finalizing |
| file | validation → metadata_extraction → content_scan → publishing → finalizing |
| video | validation → metadata_extraction → *(Task 9: transcoding…)* |

- **`finalizing`** moves the asset to `ready`, with the outbox event
  `asset.processing.completed`. The runner then marks the job `succeeded`.
- **Video isn't registered in production yet.** Its steps exist and are tested, but its
  pipeline would end before an asset can be `ready`. Until Task 9 the video queue isn't
  consumed and video jobs wait.

## 3. Type detection: the bytes, and only what's needed

`FileTypeDetector` is a port (`src/common/media/`); its adapter is in `src/lib/media/`. It
**never downloads a whole file and never extracts anything**. Reads are ranged GETs
(`StorageByteSource`).

1. **Signatures:** the `file-type` package (v22), applied to the head only
   (`VALIDATION_HEAD_SIZE`, 64 KiB). `file-type` is ESM-only; the project is ESM, so a plain
   static import works in the build, the tests and the worker.
2. **ZIP containers** (DOCX, PPTX, XLSX, plain ZIP) use our own reader, by design.
   - **Why not `file-type`:** it walks the local file headers and inflates
     `[Content_Types].xml` (capped at 1 MiB).
   - **What we read:** the end-of-central-directory record (in the last 64 KiB), the ZIP64
     record when there is one, then the central directory. That gives entry names and
     declared sizes. Nothing is decompressed, so a zip bomb costs no more than its directory.
   - **Limits:** `VALIDATION_ZIP_MAX_DIRECTORY_SIZE` (16 MiB) and
     `VALIDATION_ZIP_MAX_ENTRIES` (65 535). Beyond them, or with a damaged directory, the
     file is `CORRUPT_FILE`.
   - **Classification by entry names:** `[Content_Types].xml` plus `word/`, `ppt/` or `xl/`
     means DOCX, PPTX or XLSX. `META-INF/MANIFEST.MF` means a Java archive. Anything else is
     `application/zip`.
   - **Macros:** an Office file containing `vbaProject.bin` fails with
     `MACRO_ENABLED_DOCUMENT`, whether it is a document, a presentation or a spreadsheet.
     Inside a plain ZIP that file is just a file.
3. **Text** has no signature: valid UTF-8 (or UTF-16 with a byte-order mark), with no NUL or
   control characters.
   - The declared type only picks among text types: `text/csv` → CSV;
     `application/json` → JSON, if it starts with `{` or `[`; otherwise `text/plain`.
4. **Anything else** is `UNSUPPORTED_FILE_TYPE`.

## 4. Declared type vs real type

**The type found in the bytes is the truth.**
- It is saved on the asset as **`detectedContentType`** (a new column, also in the API's
  asset view) and is the type delivery serves.
- **A different but allowed type passes,** and the mismatch is logged at info. Example: a
  PNG declared as JPEG is an `image/png` asset. There is no `CONTENT_TYPE_MISMATCH` code.
- **`TYPE_NOT_ALLOWED`** only when the real type isn't on the asset type's allowlist (the
  same `UPLOAD_*_CONTENT_TYPES` used at upload). A renamed `.exe` is a known type that isn't
  allowed. Bytes of no known type fail with `UNSUPPORTED_FILE_TYPE`.
- **Download names follow the real type.** A document uploaded as `notes.pdf` that is really
  a DOCX is served as `notes.docx`.

**Sizes are checked again.**
- `SIZE_MISMATCH`: storage holds another size than the upload verified. The object was
  replaced afterwards, for instance through a presigned PUT that was still valid.
- `FILE_TOO_LARGE`: over the type's limit, which may have changed since the upload.

## 5. Metadata

Every asset gets `sizeBytes` in `metadata`. The field stays open for more facts.

- **Images:**
  - Width and height come **from the header only** (`image-size`, no decoding), as the image
    displays: EXIF orientations 5–8 swap the two.
  - If the first 64 KiB isn't enough (a large EXIF block), up to 1 MiB is read.
  - More than `IMAGE_MAX_PIXELS` (50 megapixels) fails with `IMAGE_DIMENSIONS_TOO_LARGE`;
    an unreadable header fails with `CORRUPT_FILE`.
- **Video:**
  - `ffprobe` reads through a **presigned GET**, so it fetches only the byte ranges it needs
    (`StoragePort.presignGet`, new and internal: never handed to clients).
  - Recorded: duration, width and height as displayed, codecs, frame rate, rotation, audio
    channels and sample rate, bit rate, container.
  - Media ffprobe can't read fails with `CORRUPT_FILE`, no video stream with
    `UNSUPPORTED_FILE_TYPE`. Network or tool failures are transient.
- **Documents and files:** nothing yet. PDF page counts and DOCX/PPTX page and slide counts
  are skipped for now.

## 6. Publishing: a copy inside storage

**Originals are never served** (ADR 012), so `publishing` copies the validated, unchanged
bytes to the outputs, **inside storage** (`StoragePort.copyObject`, new; the bytes don't pass
through the worker). The copy carries `detectedContentType` and immutable caching.

| Asset | Output kind | Key |
|---|---|---|
| document | `document` | `outputs/{assetId}/file` |
| file | `file` (new) | `outputs/{assetId}/file` |
| image | `image_original` (new) | `outputs/{assetId}/file` |

> **Amended by ADR 023 (Task 12):** these were `outputs/{assetId}/file/{name}` (the name's
> extension following the real type) and `outputs/{assetId}/images/original.{ext}`. One fixed
> key lets the edge verifier find the file from the asset id; the download name, with the real
> type's extension, now comes from the URL. Existing files: `npm run storage:relocate`.

A single CopyObject copies at most 5 GiB. So `UPLOAD_DOCUMENT_MAX_SIZE`,
`UPLOAD_IMAGE_MAX_SIZE` and `UPLOAD_FILE_MAX_SIZE` are capped at 5 GiB, and the config
refuses more.

## 7. Image variants (feature flag, off)

`IMAGE_VARIANTS_ENABLED`, false by default. When it is on:
- **Variants:** WebP (`IMAGE_VARIANT_QUALITY`, 80), one per `IMAGE_VARIANT_WIDTHS` entry
  (320, 640, 1280) that is narrower than the image. **Never upscaled.** Each is written to
  `outputs/{assetId}/images/w{width}.webp`.
- **Processing:** auto-rotated from EXIF, then every metadata block (EXIF, GPS, ICC) is
  dropped; sharp keeps none unless asked.
- **The adapter:** `sharp` (libvips) sits behind the `ImageProcessor` port and is used only
  for variants. Header reads use `image-size`.
- **Memory:** the original is read into memory. Images are at most `UPLOAD_IMAGE_MAX_SIZE`
  (50 MiB), and decoding needs the whole file anyway.

## 8. Generic files

- **An allowlist,** `UPLOAD_FILE_CONTENT_TYPES`: ZIP, CSV, plain text, XLSX, JSON. Anything
  else, executables included, fails with `TYPE_NOT_ALLOWED`. The same list now applies when
  an upload is created (`CONTENT_TYPE_NOT_ALLOWED` there).
- **ZIP files are stored as they are,** and never extracted.
- **`content_scan`** is the malware-scan hook: a `ContentScanner` port whose default adapter
  accepts everything. A real scanner (e.g. ClamAV) throws a permanent error when it finds
  something. No scanning is implemented now.

## 9. FFmpeg

- **Never bundled through npm.** `TranscoderPort` (probe only, for now) has the adapter
  `FfmpegTranscoder` (`src/lib/ffmpeg/`, worker only). It runs the tools as child processes
  that take the job's abort signal.
- **Paths:** `FFMPEG_PATH` and `FFPROBE_PATH`; by default they are found on `PATH`.
- **Worker image** (`Dockerfile`, target `worker`): the static build
  `mwader/static-ffmpeg:9.1`, pinned by digest.
- **CI:** copies the same binaries out of that image.
- **Local dev:** `winget install ffmpeg` on Windows, `brew install ffmpeg` on macOS, the
  distribution's package on Linux.
- **Startup and readiness:** the worker checks `ffprobe -version` at startup and logs an
  error if it fails. Its readiness includes an `ffprobe` check, answering 503 while ffprobe
  is missing or failing (re-checked at most every 10 s). The api doesn't need FFmpeg and
  doesn't check it.

## Tests

- **Unit:**
  - the ZIP directory reader: entries, comments, ZIP64, limits, damaged archives, and a zip
    bomb read with a few KiB
  - text sniffing
  - the detector, with real `file-type`: PDF, images, an executable, DOCX/PPTX/XLSX,
    macros, plain ZIP vs JAR, text formats, reads limited to the head
  - the sharp adapter (header sizes, orientation, resize, no upscale, EXIF stripped,
    pixel limit)
  - the ffprobe parser
  - the permanent marker
  - the config
- **Integration** (real uploads to MinIO, the real worker, BullMQ, FFmpeg):
  - PDF, DOCX and PPTX documents reach `ready`, published with their real type
  - **a renamed `.exe` declared as a PDF fails on the first attempt** with
    `TYPE_NOT_ALLOWED`; unknown bytes with `UNSUPPORTED_FILE_TYPE`
  - **a macro DOCX** fails with `MACRO_ENABLED_DOCUMENT`; a damaged DOCX with `CORRUPT_FILE`
  - a replaced object fails with `SIZE_MISMATCH`
  - **an image over the pixel limit** fails from its header alone
  - **a PNG declared as JPEG** passes, as `image/png`
  - variants, when on: widths, no upscale, upright, no EXIF
  - **allowed files** (ZIP, CSV, TXT, XLSX, JSON) reach `ready`; an executable declared as
    a ZIP is refused
  - **a 1 GiB zip bomb** is stored with under 200 KiB read and no download
  - **a storage error during validation** is retried
  - **resuming from the last checkpoint,** after a failure and after a worker process
    killed mid-pipeline
  - video metadata via ffprobe, and a damaged video
  - the worker's readiness with and without ffprobe

## Consequences

- **A file is never trusted by its name or declared type.** What Main receives
  (`detectedContentType`, metadata, outputs) comes from the bytes.
- **Main sees new errorCodes** on failed assets (the seven above), and `detectedContentType`
  on the asset view.
- **Archives are stored unexamined beyond their directory.** Whoever downloads and extracts
  one bears a zip bomb's cost. Rejecting archives by declared inflated size is an open
  question.
- **Task 9** registers the video pipeline, continuing after `metadata_extraction`. Video
  probing already works.
