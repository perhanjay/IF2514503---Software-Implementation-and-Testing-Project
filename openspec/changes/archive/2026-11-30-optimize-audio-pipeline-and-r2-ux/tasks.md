# Tasks

## 1. Database Schema & Lossless FLAC / Preview Audio Engine (Worker + Prisma)

- [x] 1.1 Add nullable `rawPreviewKey` and `repairedPreviewKey` fields to `Track` in `backend/prisma/schema.prisma`, generate the Prisma migration via `npx prisma migrate dev --name add_track_preview_keys`, and verify `npx prisma generate` succeeds cleanly.
- [x] 1.2 Update `worker/src/workbench/silence_trimmer.py`, `worker/src/workbench/stem_separator.py`, `worker/src/workbench/audio_exporter.py`, and `worker/src/worker.py` to preserve 1-channel mono when input is mono during split/repair/export, encode repaired Studio tracks (`FIXED_<name>.flac`), separated Workbench stems (`<name>.flac`), and split Workbench assets in lossless `FLAC 24-bit` by default, and generate lightweight `MP3 192 kbps` preview proxies alongside lossless outputs (returning `previewKey`s in worker payloads). Verify with unit tests in `worker/tests/` checking FLAC 24-bit headers, mono preservation, and MP3 preview byte generation.
- [x] 1.3 Add a worker preview-generation command (`--preview-stdin` or helper in `worker/src/worker.py`) for Studio `raw` tracks and run `pytest tests/` in `worker/` to confirm all worker unit & orchestration tests pass.

## 2. Direct-to-R2 Workbench Upload & Lossless/Preview API Contracts (Backend)

- [x] 2.1 Implement `POST /api/v1/workbench/upload-init` in `backend/src/routes/workbenchRoutes.js`, `workbenchController.js`, and `workbenchService.js` to validate `.wav`/`.flac`/`.mp3` metadata (`<= 100 MB`) and return presigned staging `PUT` URLs (`workbench/<userId>/staging/...`) without charging tokens; verify with integration tests in `backend/tests/13_audio_workbench.test.js` and `30_whitebox_workbench_validation.test.js`.
- [x] 2.2 Update `POST /api/v1/workbench/separate` and `POST /api/v1/workbench/split` to accept `sourceStorageKey` (enforcing `workbench/<userId>/` ownership, no `..`, S3 `HeadObject` size check, and `music-metadata` header validation before token deduction) while keeping existing bounded `multipart/form-data` fallback; update `attachStemUrls`, `splitAudio`, and `sendJobToSession` for `.flac` masters + `previewAudioUrl` + staging cleanup, and verify all workbench tests pass.
- [x] 2.3 Update `SessionService.getSessionAudioSources`, `SessionService.downloadSessionRepairedZip` (`?format=auto|flac24|wav24|mp3_320`, defaulting to lossless `.flac`), `SessionService.completeUpload` / `uploadDirect` (non-blocking raw preview proxy generation), and `cleanupSessionStorageKeys` (purging `rawPreviewKey` & `repairedPreviewKey`) in `backend/src/services/sessionService.js` and `sessionController.js`; verify with updated export/audition tests in `backend/tests/06_audition_player_uc16.test.js`, `10_features_paket4.test.js`, and `24_whitebox_session_service_exports.test.js`.

## 3. Asynchronous Studio Processing & Authenticated Socket.IO Progress (Backend)

- [x] 3.1 Update `backend/src/server.js` so authenticated Socket.IO connections automatically join `user:<userId>` and export a safe user-room emitter helper (`emitToUser(userId, event, payload)`), verifying room isolation in `backend/tests/34_security_wave2_perimeter.test.js`.
- [x] 3.2 Refactor `SessionService.classifySession`, `diagnoseSession`, and `repairSession` (plus `SessionController` & `sessionRoutes.js`) to run preconditions/token deduction synchronously, persist Redis job state, enqueue background execution against the persistent Python worker, return HTTP `202 Accepted`, emit `session:progress` / `session:completed` / `session:failed` to `user:<userId>`, and handle atomic `REFUND` + status restoration on failure.
- [x] 3.3 Add `GET /api/v1/sessions/:id/job-status` (owner/admin-guarded, rate-limited with `statusPollingLimiter`) and update `backend/tests/04_integration_uc12_uc13.test.js`, `05_repair_uc14_uc15.test.js`, `21_whitebox_session_controller.test.js`, and `27_whitebox_session_service_lifecycle.test.js` to verify `202` dispatch, `409` concurrency guard, auto-refund, and `job-status` polling.

## 4. Frontend Direct-to-R2 Workbench, Preview Playback, & Async Studio UX

- [x] 4.1 Update `frontend/src/stores/workbench.js`, `StemSeparatorTab.vue`, and `AssetSplitterTab.vue` to upload local files via `POST /api/v1/workbench/upload-init` → `uploadFileToPresignedUrl` → JSON `/separate` or `/split` (showing upload byte progress), and prefer `previewAudioUrl` for Web Audio preview playback while keeping downloads lossless; verify with `frontend/tests/workbenchActions.test.mjs` and `workbenchPolling.test.mjs`.
- [x] 4.2 Update `frontend/src/composables/useMultitrackPlayer.js` and `MultitrackAuditionPanel.vue` to prefer `rawPreviewUrl` / `repairedPreviewUrl` (with fallback to `rawAudioUrl` / `repairedAudioUrl`), verifying `frontend/tests/useMultitrackPlayer.test.mjs` passes.
- [x] 4.3 Update `frontend/src/views/DashboardView.vue` to subscribe to authenticated Socket.IO `session:progress` / `session:completed` / `session:failed` events (with `GET /api/v1/sessions/:id/job-status` polling fallback), render step/percentage progress during Classify/Diagnose/Repair, and pass the selected download format (`flac24`/`wav24`/`mp3_320`) on Studio ZIP download; verify `npm test` and `npm run build` in `frontend/`.

## 5. End-to-End Verification

- [x] 5.1 Run full `pytest tests/` in `worker/`, full `npm test` in `backend/`, and `npm run build` + `vitest` in `frontend/` (plus `npx playwright test` if E2E environment is active), confirming zero regressions across upload, separation, split, Studio classify/diagnose/repair, preview playback, and ZIP download.

## Workflow follow-up

- Archive the change (`openspec archive optimize-audio-pipeline-and-r2-ux`) after all tasks are implemented and verified.
