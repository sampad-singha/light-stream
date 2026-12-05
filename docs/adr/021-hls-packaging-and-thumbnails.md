# 021 — HLS packaging, master playlist, poster, thumbnail strip, pipeline switches

- Status: accepted
- Date: 2026-12-05
- Task: 10 (plan Task 10, README §5.2, §11, §12)
- Builds on: ADR 012 (key layout, cache headers), ADR 019 (checkpoints), ADR 020 (profile v1,
  fan-out jobs)
- Changes: ADR 020 §1 (how the peak bitrate is measured) and §4 (no rendition MP4s in storage)

## Context

Task 9 encodes each rendition and the audio in its own child job, and the finalize job only
records them. Task 10 makes the result playable by a standard HLS player: segments and
playlists, a master playlist, a poster, an optional thumbnail strip for scrubbing, and the
`ready` event Main waits for. It also adds a way to keep a pipeline off in production while it
is proven in a test environment.

## 1. Packaging: FFmpeg behind `PackagerPort`

- **HLS with fMP4 segments** (CMAF-style), **VOD** playlists (`#EXT-X-PLAYLIST-TYPE:VOD`,
  `#EXT-X-ENDLIST`), **6 s segments** (`segmentSeconds` in profile v1).
  - Profile v1 puts a keyframe every 2 s with no scene cuts, so 6 s segments cut on keyframes.
  - Every rendition cuts at the same times, so a player switching renditions always lands on
    a segment boundary (checked across renditions in the integration test).
  - fMP4, not TS: DASH and DRM later can use the same files. No target device needs TS today.
- **`PackagerPort.packageHls({source, outputDir, segmentSeconds, kind, signal})`**: one track
  in, one HLS media playlist out (`init.mp4`, `seg_{n}.m4s`, `index.m3u8`).
  - The default adapter, `FfmpegPackager`, runs FFmpeg's HLS muxer with `-c copy`: nothing is
    re-encoded.
  - Shaka Packager can replace it behind the same port (for DRM, §6).
- **Encode, then segment.** Each rendition job encodes to a local MP4, packages it in the same
  workspace, uploads, and deletes the local files. We chose this over encoding straight to HLS
  because:
  - the encoder and the packager stay separate, so the packager can be swapped
  - bitrates are measured on the real segments (§3)
  - the extra disk is one more copy of one rendition, inside the disk admission margin
    (ADR 020 §5)
- **The upload:**
  - media files go up 4 at a time
  - **the playlist goes last**, so a playlist never names a segment that isn't stored yet
  - `Cache-Control` is immutable (ADR 012): every file under `v{n}/` is final
- **Nothing intermediate is kept.**
  - Task 9 uploaded `{rendition}/video.mp4` and `audio/audio.m4a`. That code is removed
    (`ObjectKeys.renditionVideo` / `audioTrack`, `TranscoderPort.measureBitrate`). No such
    objects existed in the dev or test buckets: video never ran outside tests.
  - The original is kept. Any re-encode starts from it (a new profile version, a new `v{n}/`).
- **Every URI the packager writes is relative.** FFmpeg runs with the output directory as its
  working directory, so it writes bare file names (`init.mp4`, `seg_0.m4s`).
- **Audio and video stay in sync: `-avoid_negative_ts disabled`.**
  - The video's first frames carry a B-frame delay (2 frames, so 80 ms at 25 fps), and the
    AAC track starts with 1024 priming samples. In the encoded MP4s, edit lists absorb both.
  - FFmpeg's default for a remux instead shifts each track's timestamps up to make them
    non-negative. Audio and video are packaged separately, so they shift by different
    amounts: in hls.js the picture started 80 ms late and the sound 21 ms early.
  - With the shift disabled, both edits become media-time offsets in `init.mp4`. Both tracks
    then present from 0. Measured in Edge with hls.js: video and audio both buffered from
    0.000 s, against 0.08 s and 0 s before.
  - Segment durations don't change. The playback integration test asserts both tracks start
    at 0.
- **The worker's FFmpeg check** (readiness, ADR 020 §8) now also requires the `hls` and `mp4`
  muxers and the `select` filter (thumbnails). The pinned image and the local Gyan build have
  them.

## 2. Object layout (README §11)

```
outputs/{assetId}/v{n}/master.m3u8
outputs/{assetId}/v{n}/{rendition}/index.m3u8 | init.mp4 | seg_{i}.m4s     (1080p, 720p, 480p, 360p)
outputs/{assetId}/v{n}/audio/index.m3u8 | init.mp4 | seg_{i}.m4s           (the shared audio track)
outputs/{assetId}/v{n}/poster.jpg
outputs/{assetId}/v{n}/thumbs/sheet_{000}.jpg | thumbnails.vtt
```

`AssetOutput` rows:

| Kind | Row | Metadata |
|---|---|---|
| `hls_master` | one | |
| `hls_rendition` | one per video rendition | its measured facts |
| `audio` | the audio playlist | |
| `poster` | one | `width`, `height`, `atSeconds` |
| `thumbnail_sheet` | one per sheet | |
| `thumbnail_vtt` | the index | `count`, `intervalSeconds`, tile size |

- **Migration:** the `asset_output_kind` enum value `thumbnail_strip` is renamed
  `thumbnail_sheet`, and `thumbnail_vtt` is added (`RENAME VALUE` + `ADD VALUE`). It is safe on
  a non-empty table.

## 3. The master playlist: written by our code

FFmpeg writes only the media playlists. The finalize job's **`master_playlist`** step writes the
master, from facts it knows:

```
#EXTM3U
#EXT-X-VERSION:7
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Main",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=…,AVERAGE-BANDWIDTH=…,CODECS="avc1.64001e,mp4a.40.2",RESOLUTION=640x360,FRAME-RATE=25.000,AUDIO="audio"
360p/index.m3u8
…
```

- **Variants are lowest bandwidth first,** one per rendition. They all share **one audio
  group**.
- **No audio-only variant.** On a poor network a player could switch to it and show a black
  picture. The audio playlist still exists, for a possible future "listen only" mode.
- **Without audio:** no `EXT-X-MEDIA`, no `AUDIO=` and a video-only `CODECS`.
- **`BANDWIDTH`** is the rendition's **peak** segment bitrate plus the audio's peak.
  **`AVERAGE-BANDWIDTH`** is the same sum, from the averages.
- **How bitrates are measured** (`segmentBitrates`; this replaces ADR 020's packet windows):
  each segment's file size over its duration, so the moof/mdat overhead the player actually
  downloads is included.
  - The average is over the whole track.
  - The peak is the busiest segment. A last segment shorter than half the target is left out
    (half a second of a scene change would overstate it), and the peak is never below the
    average.
- **`CODECS`** comes from the encoded stream (ffprobe profile and level). Examples:
  `avc1.64001f` (High, 3.1), `mp4a.40.2` (AAC-LC); HE-AAC would be `mp4a.40.5`.
- **`FRAME-RATE`** has 3 decimals. **`RESOLUTION`** is the rendition's displayed size, so
  portrait videos are e.g. `720x1280`.
- **URIs are relative, enforced in code.** `buildMasterPlaylist` refuses an absolute URI.
  Relative URIs make the path-token scheme in Task 12 work, and any CDN.

## 4. Poster

- **Taken from the top rendition, not the original.** The finalize job doesn't download the
  source again; it downloads `init.mp4` plus the one segment holding each candidate time.
  Init plus a segment is a playable fragmented MP4.
- **Candidates:**
  - 10 % of the duration, at least 1 s
  - if that frame is **near-black** (mean luma ≤ `POSTER_BLACK_LUMA_MAX`, 20) or **flat**
    (luma standard deviation ≤ `POSTER_FLAT_STDEV_MAX`, 5), then 20 %, 30 % and 5 %
  - if all of them fail, the first candidate
  - candidates are capped just before the end, and repeats are dropped
- **Output:** a JPEG at most `POSTER_MAX_WIDTH` (1280) wide, or the source width if smaller,
  aspect kept, quality `POSTER_QUALITY` (80, mozjpeg). Stored as kind `poster`, with the time
  it was taken from.

## 5. Thumbnail strip (on by default: `THUMBNAILS_ENABLED`)

- **Taken from the lowest rendition** (small and quick to decode), not the original: its init
  plus every segment, as one fragmented MP4 in the workspace.
- **Frames:**
  - one every `THUMBNAIL_INTERVAL` (10 s): FFmpeg's `select` on time, so the frames don't
    depend on the frame rate
  - `THUMBNAIL_WIDTH` (160) px wide; the height follows the aspect ratio, rounded to even
- **Sheets:** `THUMBNAIL_COLUMNS` × `THUMBNAIL_ROWS` (10 × 10) tiles per JPEG sheet, quality
  `THUMBNAIL_QUALITY` (70).
  - A sheet has only the rows it needs; a single row is only as wide as its tiles.
  - 100 tiles per sheet is about 16 minutes of video per sheet.
- **WebVTT index (`thumbnails.vtt`):**
  - one cue per frame, back to back from 0, the last ending at the duration
  - each cue's text is `sheet_000.jpg#xywh=x,y,w,h`, **relative to the VTT**
- **Stored as kinds `thumbnail_sheet` (each sheet) and `thumbnail_vtt`.**

## 6. Encryption: none yet, and room for it later

- **The segments are stored unencrypted.** Today's protection is the delivery token (Task 12).
- **AES-128 (HLS), or CENC/cbcs for FairPlay and Widevine, can come later by re-packaging, not
  re-encoding:**
  1. Read the stored fMP4 init and segments.
  2. Package them again (Shaka Packager behind `PackagerPort`, with a key from a key service)
     into a new path (a new profile or packaging version).
  3. Switch the asset over.
- **Why this works:**
  - fMP4/CMAF is the container both FairPlay (cbcs) and Widevine (cenc/cbcs) need
  - the keyframe alignment and segment boundaries stay
  - the master playlist is ours, so adding `#EXT-X-KEY` / `#EXT-X-SESSION-KEY` is a code
    change, not a packager feature

## 7. Finalize and the `ready` event

- **The finalize job's steps** (checkpointed, ADR 019): `renditions_recorded →
  master_playlist → poster → thumbnails → finalizing`, then the job `succeeded`.
  - **Each step writes to storage first** (idempotent: the same keys again), then commits
    its `AssetOutput` rows and its checkpoint in one transaction.
  - **So a retry after a crash resumes at the first unfinished step:** no duplicate outputs,
    and one `ready` event. Integration test: writing `thumbnails.vtt` fails once, and the
    retry ends with exactly one row per output and one `asset.processing.completed`.
- **The finalize job gets the same duration-based timeout as the children** (ADR 020 §3).
  The poster and the strip decode video, so the queue's default would be too short for a
  long lecture.
- **The ready event** (`asset.processing.completed`): its outbox payload gains `data`, set by
  the transition:

  ```json
  {
    "durationSeconds": 125.4, "width": 1920, "height": 1080, "profileVersion": 1,
    "renditions": [{ "name": "1080p", "width": 1920, "height": 1080, "averageBitrate": 4100000, "peakBitrate": 5200000 }, …],
    "hasAudio": true, "hasPoster": true, "hasThumbnailStrip": true
  }
  ```

  - `width` and `height` are the top rendition's.
  - **No storage keys and no URLs:** Main builds playback URLs from `assetId` (Task 12).
    The integration test checks the payload has none.

## 8. Pipeline switches and rollout

- **One switch per pipeline:**
  - `PIPELINE_VIDEO_ENABLED` (default **false**)
  - `PIPELINE_DOCUMENT_ENABLED`, `PIPELINE_IMAGE_ENABLED`, `PIPELINE_FILE_ENABLED` (default
    **true**)
- **Behaviour of a switched-off pipeline:**
  - **Uploads are still accepted** and the job still enqueued: the switch is about
    processing, not the API.
  - **A worker doesn't consume a queue all of whose pipelines are off.** Its jobs wait in the
    queue; the worker logs which queues it skips.
  - **A job that reaches a worker for a switched-off pipeline** (a shared queue) is put back
    without using an attempt (`JobDeferral`). It is checked again after
    `PIPELINE_DISABLED_RECHECK` (10 min).
  - Turning the switch on and restarting the workers processes the backlog. Nothing fails
    because a pipeline was off.
- **Rollout of video:**
  1. **Now:** off in production.
  2. **A test environment** with `PIPELINE_VIDEO_ENABLED=true` runs real sample lectures
     against the **dev R2 bucket**. This needs that environment's credentials: it is the
     team's step, tracked in PROJECT.md.
  3. **Production** is enabled **after Task 12** (delivery tokens), after a **manual end-to-end
     playback check** through the real delivery path.

## Tests

- **Unit:**
  - master playlist: audio group, sort order, bandwidth sums, no audio, refusing absolute URIs
  - `playlistUris` / `isRelativeUri`
  - media playlist parsing
  - `segmentBitrates`: average, peak, a short tail, a single segment, peak ≥ average
  - `codecString`: High, Main, Constrained Baseline, LC, HE-AAC; refusing an unknown codec
  - thumbnail layout: tile positions, sheet count, even tile height; WebVTT cues, sheet
    change after 100 tiles, hours
  - poster candidate times and the black/flat test
  - ready data
  - config: switches, defaults, bounds
- **Integration** (generated clips, real FFmpeg, MinIO, BullMQ, hls.js in Chrome or Edge):
  - **1080p with audio:** four renditions plus audio as HLS, and the master's attributes
    - every URI in the master, the media playlists and the WebVTT is relative
    - VOD playlists
    - keyframes at 0, 2 and 4 s in the stored segments
    - only HLS, the poster and the thumbnails in storage; an empty workspace
    - one ready event with exactly the fields above, and no key or URL
  - **a 20 s clip:**
    - segments of 6, 6, 6 and 2 s, with the same boundaries in every rendition and the audio
    - its first 3 s are black, so the poster comes from 4 s (20 %), not black
  - **a 125 s clip:** 13 thumbnails on one 1600 × 180 sheet, cues back to back from 0 to
    125 s, every `#xywh` inside the sheet
  - **no audio:** a master with no audio group and video-only `CODECS`, and `hasAudio: false`
  - **finalize crash and retry:** no duplicate outputs, one ready event
  - **playback:** hls.js in a branded Chrome or Edge plays the master from MinIO through a
    local static proxy
    - it switches up to the top rendition and back down to the lowest
    - no fatal error
    - video and audio both buffered from 0 (in sync)
  - **Task 9's cases** (60 fps, rotation, HDR, limits, disk admission, a killed rendition)
    now run through to `ready`
  - **the job-queue wiring:** by default the video queue isn't consumed
- **CI:** the runner's Chrome (`PLAYBACK_BROWSER_CHANNEL=chrome`). Locally, Chrome or Edge.
  Playwright's own Chromium can't play H.264, so it isn't used.

## Known gaps

- **The finalize job has no disk admission.** It downloads at most the lowest rendition plus
  two segments: for a 6 h video at 360p's 0.8 Mbps cap, about 2.2 GB, within the 5 GiB
  headroom the children's admission keeps free.
- **No live test against R2 and real lectures yet** (rollout step 2).
- **Thumbnails of a very long video take a while:** the whole lowest rendition is decoded at
  its frame rate, with only the selected frames scaled.
