# Tasks

## 1. Staging Init Validation & Presigned Key Isolation

- [x] 1.1 Harden `SessionController.initUpload` and `SessionService.initSession` to validate file count (`1..50`), supported standalone audio extensions/types (`.wav`, `.flac`, `.mp3`, `.aiff` rejecting `.zip`), per-file declared size (`1..250 MB`), and cumulative session size (`<= 500 MB`) with HTTP `400`, issuing staging keys under `sessions/<sessionId>/staging/<trackId>-<sanitizedFileName>`, and update/verify unit and integration tests (`tests/03_ingestion.test.js`, `tests/21_whitebox_session_controller.test.js`).

## 2. Upload Completion, R2 Verification & Staging Cleanup

- [x] 2.1 Implement `POST /api/v1/sessions/:id/complete-upload` (`SessionController.completeUpload` + `SessionService.completeUpload`) with ownership check, `HeadObjectCommand` existence & actual size validation, bounded `GetObjectCommand` stream metadata parsing (`music-metadata` `parseStream`), `CopyObjectCommand` promotion to `sessions/<sessionId>/raw/...`, staging object deletion, and idempotent `READY` transition, verified by whitebox and MinIO integration tests in `tests/03_ingestion.test.js` and `tests/21_whitebox_session_controller.test.js`.
- [x] 2.2 Guard all downstream studio operations (`verifySession`, `classifySession`, `diagnoseSession`, `repairAuto`, `repairCustom`, `getAudioSources`, `downloadSession`, `downloadReport`, `updateTrackLabel`, `createPair`, `deletePair`, `finalizeClassification`) against `UPLOADING` sessions with HTTP `409`, verify R2 object presence in `verifySession`, add staging cleanup on `deleteSession` plus `SessionService.cleanupAbandonedUploads`, and verify via automated tests in `tests/03_ingestion.test.js` and `tests/27_whitebox_session_service_lifecycle.test.js`.

## 3. Browser Direct-to-R2 Upload UI & Per-File Retry

- [x] 3.1 Create isolated `XMLHttpRequest` presigned `PUT` upload helper (`frontend/src/utils/presignedUpload.js`) without injecting Axios Authorization headers, supporting byte progress callbacks and `403` expiry detection, and verify with unit tests in `frontend/tests/presignedUpload.test.mjs`.
- [x] 3.2 Update `frontend/src/views/UploadSessionModal.vue` to route standalone audio files through `upload-init` → direct `PUT` to R2 with per-file status/byte progress + single-file retry → `complete-upload`, route `.zip`-only uploads through `/api/v1/sessions/upload-direct`, reject mixed `.zip` + audio selections, and verify with Vitest component tests (`frontend/tests/criticalViews.test.mjs`) and `npm run build`.

## 4. R2 Deployment Documentation & Full Verification

- [x] 4.1 Document required Cloudflare R2 CORS JSON policy (`AllowedMethods: PUT/GET/HEAD`, `AllowedHeaders: Content-Type`, `ExposeHeaders: ETag`), `S3_REGION=auto`, and `S3_ENDPOINT`/`S3_PUBLIC_ENDPOINT` setup in `.env.example` / deployment docs, then run full backend (`POLARIS_FAST_STEM_MODE=1 npm test`), frontend (`npm test && npm run build`), and `openspec validate "direct-r2-session-upload" --strict` confirming zero failures.

## Workflow follow-up

- Review and archive `direct-r2-session-upload` via `openspec archive` after implementation and verification pass.
