# Design

## Context

See `proposal.md` for problem motivation. In the current codebase (after our Phase-1 internal performance fixes):
- `backend` already runs streaming ZIP (`archiver` in `backend/src/utils/zipStream.js`), bounded S3 concurrency (`backend/src/utils/concurrency.js`), and a persistent Python worker daemon (`worker/src/daemon.py` + `backend/src/services/pythonWorkerClient.js`).
- However, worker outputs still enforce `WAV PCM_24` (`silence_trimmer.py`, `stem_separator.py`, `worker.py`) and mono-to-stereo duplication (`_ensure_stereo_2d`), browser Web Audio players (`useMultitrackPlayer.js`, `StemSeparatorTab.vue`, `AssetSplitterTab.vue`) still download full lossless files, Workbench `/separate` & `/split` still proxy uploads through Express Multer (`workbenchRoutes.js`), and Studio Workspace (`classify`, `diagnose`, `repair`) still blocks HTTP connections synchronously while `server.js` already initializes an authenticated `SocketIOServer`.
- Deployment runs directly on host servers (non-Docker, e.g., PM2/`systemd` + reverse proxy + Cloudflare R2) with CPU-only inference.

## Goals / Non-Goals

**Goals:**
- Cut lossless storage & R2 transfer sizes by ~40–60% (and up to ~80% for mono stems) using `FLAC 24-bit` defaults and mono channel preservation.
- Cut browser Web Audio audition load payloads by ~85–90% via lightweight compressed preview proxies (`MP3 192 kbps` / `Opus`), while keeping downloads and `send-to-session` 100% lossless.
- Eliminate server/proxy hop on Workbench audio uploads via direct-to-R2 presigned `PUT` URLs.
- Eliminate reverse-proxy HTTP timeouts (`60s` Nginx / `100s` Cloudflare) on Studio `classify`, `diagnose`, and `repair` via `202 Accepted` async jobs + Redis state + authenticated Socket.IO progress + polling fallback.

**Non-Goals:**
- Rewriting DSP algorithms or changing audio diagnostic thresholds (`35 Hz` sub-rumble, `-3.0 dBFS` headroom, 4× true-peak oversampling).
- Modifying `sessions/<id>/raw/` immutability or removing existing `multipart/form-data` fallback support on Workbench routes (needed by existing API tests/callers).
- Changing GPU hardware requirements or introducing external cloud transcoding SaaS dependencies.

## Decisions

### 1. Default Lossless Format: `FLAC 24-bit` via `soundfile` + Channel Preservation
- **Decision**: Encode repaired Studio stems (`FIXED_<name>.flac`), separated Workbench stems (`<name>.flac`), and split Workbench assets (`<idx>_<name>.flac`) using `soundfile` (`format="FLAC", subtype="PCM_24"`), preserving 1-channel mono for mono inputs in Studio repair and Workbench split/export.
- **Rationale**: `libsndfile` (already bundled via `soundfile`) natively encodes 24-bit lossless FLAC with zero extra subprocess overhead, preserving full 24-bit dynamic range at ~40–60% smaller size than `PCM_24` WAV. Demucs (`htdemucs`) outputs 2-channel stereo inherently, so separated stems remain stereo FLAC.
- **Alternative Considered**: Keep WAV on S3 and compress only in ZIP — rejected because WAV is poorly compressible by DEFLATE (`zip`) and still wastes R2 storage and worker-to-R2 bandwidth.
- **Export Flexibility**: Studio ZIP download (`GET /api/v1/sessions/:id/download`) gains `?format=auto|flac24|wav24|mp3_320` (defaulting to `auto` → lossless `.flac`), transcoding to `wav24` or `mp3_320` on demand via the persistent Python worker when requested.

### 2. Browser Preview Proxies: MP3 192 kbps (or Web Audio–universal MP3)
- **Decision**: Generate a lightweight `MP3 192 kbps` stereo/mono preview file alongside lossless masters (`sessions/<id>/preview/raw_<trackId>.mp3`, `sessions/<id>/preview/repaired_<trackId>.mp3`, `workbench/<userId>/<jobId>/preview/<stem>.mp3`, `workbench/<userId>/split-<splitId>/preview/<idx>_<name>.mp3`) using `ffmpeg` (`libmp3lame`), and return presigned preview URLs (`rawPreviewUrl`, `repairedPreviewUrl`, `previewUrl`) in API responses.
- **Rationale**: MP3 is universally supported by `AudioContext.decodeAudioData()` across Chromium, Firefox, and Safari (unlike Opus inside WebM/Ogg on some Safari versions), encodes rapidly via `ffmpeg`, and shrinks a 4-minute 48 kHz 24-bit stereo WAV (~69 MB) to ~5.7 MB (~92% reduction).
- **Fallback Safety**: If preview generation fails or a legacy record has no preview key, API/UI cleanly falls back to the lossless presigned URL so playback never breaks.
- **Schema Strategy**: Add optional nullable `rawPreviewKey` and `repairedPreviewKey` columns on `Track` in `backend/prisma/schema.prisma` (via `npx prisma migrate dev`), and store `previewStorageKey` in Workbench Redis job/split manifests. `cleanupSessionStorageKeys` deletes preview keys too.

### 3. Workbench Direct-to-R2 Upload (`POST /api/v1/workbench/upload-init`)
- **Decision**: Mirror the existing `direct-r2-session-upload` pattern in a lighter single-file form:
  - `POST /api/v1/workbench/upload-init` validates `{ fileName, size, contentType }` (`.wav`/`.flac`/`.mp3`, `<= 100 MB`) and issues `{ uploadId, storageKey, uploadUrl, contentType }` targeting `workbench/<userId>/staging/<uploadId>-<safeName>`.
  - `POST /api/v1/workbench/separate` and `POST /api/v1/workbench/split` check `req.body?.sourceStorageKey` first (validating `workbench/<userId>/` prefix, no `..`, `HeadObject` size `<= 100 MB`, and `music-metadata` bounded header inspection via `parseS3AudioMetadata` reused from `sessionService.js`) before deducting tokens and dispatching to the worker; if no `sourceStorageKey` is provided, fall back to existing `req.file` disk Multer flow.
- **Rationale**: Reuses the battle-tested R2 CORS policy and `uploadFileToPresignedUrl` helper, removes Express/Nginx/Cloudflare proxy buffering for browser users, and preserves 100% backwards compatibility for existing multipart integration tests.

### 4. Async Studio Processing + Authenticated Socket.IO Progress
- **Decision**:
  - Extract a shared Redis job-state helper (used by both Workbench and Studio) storing `{ jobId, sessionId, userId, stage, status, progress, stepMessage, error, tokenRefunded }` with 24h TTL under `studio:job:<sessionId>` / `studio:job:id:<jobId>`.
  - Update `server.js` `io.on('connection', ...)` to immediately join `socket.join('user:' + socket.user.id)` using the already-authenticated `socket.user`.
  - In `SessionService`, `classifySession`, `diagnoseSession`, and `repairSession` run all synchronous DB/wallet/state validations, set `Session.status = 'PROCESSING'`, save initial Redis job state, enqueue the background execution (serialized per `sessionId` or using the existing worker daemon), and return `202 Accepted` immediately.
  - Background runner emits `session:progress`, `session:completed`, and `session:failed` to `io.to('user:' + userId)` at key milestones (downloading from R2, per-track analysis/classification, repair, uploading results, finalizing DB) and updates Redis state so `GET /api/v1/sessions/:id/job-status` works as a seamless polling fallback.
  - Note on `repairSession`: token deduction still happens atomically *before* returning `202`; if the background worker fails, `WalletService.creditToken(..., 'REFUND', ...)` runs idempotently and restores `Session.status` (`READY` or `REPAIRED`).
- **Alternative Considered**: Separate BullMQ worker Node process — viable later, but executing the async background promise inside Express while offloading heavy compute/I/O to the persistent Python worker daemon (`pythonWorkerClient.js`) requires zero extra Node process orchestration in non-Docker PM2/`systemd` deployments and allows direct Socket.IO emission without requiring `@socket.io/redis-emitter`.

## Risks / Trade-offs

- **[Breaking HTTP 202 on Studio endpoints]** Existing frontend callers and backend integration tests (`04_integration_uc12_uc13.test.js`, `05_repair_uc14_uc15.test.js`, `21_whitebox_session_controller.test.js`, `27_whitebox_session_service_lifecycle.test.js`) expect `200 OK` with completed `session` from `/classify`, `/diagnose`, `/repair-auto`, `/repair-custom`.
  → **Mitigation**: Update backend tests to await job completion via `GET /job-status` (or support a test-only helper), and update `DashboardView.vue` to handle `202` + Socket.IO/polling progress seamlessly.
- **[FLAC extension expectations in legacy tests]** Some existing tests assert `.wav` extensions or `PCM_24` RIFF headers on repaired/workbench files (`test_worker_orchestration.py`, `13_audio_workbench.test.js`, `24_whitebox_session_service_exports.test.js`).
  → **Mitigation**: Update test assertions to match the new `FLAC 24-bit` default while keeping explicit `?format=wav24` test coverage.
- **[Preview generation CPU cost]** Encoding MP3 192 kbps proxies for 10+ tracks adds CPU work after upload/repair.
  → **Mitigation**: Generate previews in parallel (`ThreadPoolExecutor` in `worker.py` / `ffmpeg` fast preset) and run non-blocking background preview generation on `complete-upload` or during `repair` so upload completion remains fast.
- **[Orphaned Workbench staging objects]** Users who upload via `upload-init` and abandon before `/separate` or `/split` leave objects under `workbench/<userId>/staging/`.
  → **Mitigation**: Clean up staging object after job completion/consumption or via R2 lifecycle rule / periodic cleanup alongside `cleanupAbandonedUploads`.

## Migration Plan

1. Add nullable `rawPreviewKey` and `repairedPreviewKey` to `Track` in `backend/prisma/schema.prisma` and run `npx prisma migrate dev --name add_track_preview_keys`.
2. Implement worker FLAC 24-bit default, mono preservation, and preview proxy generation (`worker/src/`), keeping backward-compatible read support for legacy `.wav` objects already stored in S3/R2.
3. Implement backend `upload-init` + `sourceStorageKey` support in Workbench, Studio `?format=` ZIP export, and async `202` Studio processing + Socket.IO user rooms + `/job-status`.
4. Update frontend stores, upload flows, Web Audio players (prefer preview URLs), and `DashboardView.vue` progress indicators.
5. Run full `pytest`, `npm test`, `vitest`, and `npm run build` verification; deploy DB migration (`npx prisma migrate deploy`) before restarting backend and persistent Python worker.
