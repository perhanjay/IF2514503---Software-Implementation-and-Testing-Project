# Proposal

## Why

In deployed environments using remote object storage (Cloudflare R2 / S3) and reverse proxies, Polaris Audio still suffers from severe file-size bloat and slow end-to-end latency across both Audio Workbench and Studio Workspace. Forcing every output into uncompressed 48 kHz 24-bit stereo WAV (`PCM_24`) inflates storage and Web Audio transfer payloads (up to hundreds of MB per session), Workbench uploads still double-hop through the backend/proxy instead of uploading directly to R2, and Studio processing stages (`classify`, `diagnose`, `repair`) block on synchronous HTTP requests that are vulnerable to proxy timeouts.

## What Changes

- **Lossless FLAC 24-bit Default & Channel Preservation**:
  - Store Workbench separated stems, split assets, and Studio repaired tracks as lossless **FLAC 24-bit** (`FIXED_<name>.flac` / `<stem>.flac`) by default instead of uncompressed 24-bit PCM WAV, cutting lossless file sizes by ~40–60% while keeping selectable `WAV 24-bit` (`wav24`) and `MP3 320 kbps` (`mp3_320`) export options.
  - Preserve mono channel layout when input audio is mono during Studio repair and Workbench export/split instead of unconditionally duplicating mono signals into 2-channel stereo.
- **Lightweight Browser Audio Preview Proxies**:
  - Generate lightweight compressed preview copies (MP3 192 kbps or Opus/AAC) alongside lossless masters for Studio tracks (`raw` and `repaired`) and Workbench stems/split assets, so Web Audio auditioning (`useMultitrackPlayer`, `StemSeparatorTab`, `AssetSplitterTab`) downloads a fraction of the bytes while downloads and `send-to-session` continue using the lossless masters.
- **Direct-to-R2 Presigned Uploads for Audio Workbench**:
  - Add presigned staging initialization (`POST /api/v1/workbench/upload-init`) and storage-key-backed execution for `/api/v1/workbench/separate` and `/api/v1/workbench/split` so browser uploads ≤ 100 MB go directly to R2/S3 without proxying through Express or Nginx/Cloudflare request buffers, while preserving existing bounded multipart uploads for API backwards compatibility.
- **Asynchronous Studio Processing with Real-Time Progress**:
  - **BREAKING (API contract evolution for Studio processing actions)**: Transition long-running Studio actions (`POST /api/v1/sessions/:id/classify`, `diagnose`, `repair-auto`, `repair-custom`) to asynchronous background jobs returning HTTP `202 Accepted` with a job/session status payload, backed by Redis job state, a dedicated status endpoint (`GET /api/v1/sessions/:id/job-status` or `GET /api/v1/sessions/:id`), and authenticated Socket.IO progress events (`session:progress`, `session:completed`, `session:failed`), preventing reverse-proxy HTTP timeouts and surfacing step-by-step progress in the Studio Dashboard.

## Capabilities

### New Capabilities
- `lossless-audio-storage-and-preview`: Default compressed-lossless `FLAC 24-bit` storage and export (with selectable `WAV 24-bit` / `MP3 320` export), mono channel preservation, and lightweight compressed audio preview proxies for fast browser Web Audio playback.
- `direct-r2-workbench-upload`: Presigned direct-to-R2/S3 staging upload initialization and `sourceStorageKey`-based execution for Audio Workbench Stem Separator and Asset Splitter, with size/extension validation and multipart fallback.
- `async-studio-processing`: Asynchronous job orchestration (`202 Accepted`), Redis job state, polling fallback, and authenticated Socket.IO real-time progress events for Studio Workspace `classify`, `diagnose`, `repair-auto`, and `repair-custom` pipelines.

### Modified Capabilities
<!-- Existing capabilities in openspec/specs/ remain intact without altering their contracts:
     - direct-r2-session-upload keeps raw uploads immutable under sessions/<id>/raw/
     - upload-dos-and-zip-protection keeps bounded diskStorage guards on multipart fallback routes -->

## Impact

- **Python Worker (`worker/src/`)**: `silence_trimmer.py`, `stem_separator.py`, `audio_exporter.py`, `worker.py` (FLAC 24-bit default encoding, mono preservation when appropriate, preview proxy generation via `ffmpeg`/soundfile, progress callback reporting for Studio stages).
- **Backend API & Services (`backend/src/`)**: `sessionController.js`, `sessionService.js`, `workbenchController.js`, `workbenchService.js`, `sessionRoutes.js`, `workbenchRoutes.js`, `server.js` (Socket.IO user-room progress emitter, async Studio job queue/state in Redis, `POST /workbench/upload-init`, FLAC default export/download handling with `format` query param on Studio ZIP download, preview URLs in `audio-sources` & workbench job responses).
- **Database (`backend/prisma/schema.prisma`)**: Optional/additive preview storage key fields or metadata on `Track` (migration via `prisma migrate dev`) and retention/cleanup handling in `cleanupSessionStorageKeys`.
- **Frontend (`frontend/src/`)**: `DashboardView.vue`, `MultitrackAuditionPanel.vue`, `useMultitrackPlayer.js`, `StemSeparatorTab.vue`, `AssetSplitterTab.vue`, `stores/workbench.js`, `utils/presignedUpload.js` (direct-to-R2 workbench upload flow, preview URL playback with lossless fallback, Socket.IO + polling Studio progress UI, Studio ZIP format selector).
- **Tests (`backend/tests/`, `worker/tests/`, `frontend/tests/`)**: Update integration & whitebox tests for FLAC 24-bit defaults, preview URLs, workbench presigned upload flow, and async `202` Studio processing + Socket.IO/polling progress.
