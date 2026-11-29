# Proposal

## Why

Polaris Audio's session upload modal (`UploadSessionModal.vue`) currently submits all multitrack stems through Express (`POST /api/v1/sessions/upload-direct`), which hits Cloudflare Proxy's 100 MB request cap on Free/Pro plans and routes heavy audio payloads through the KVM 2 VPS before reaching Cloudflare R2. Moving individual audio stem uploads directly from the browser to Cloudflare R2 via presigned `PUT` URLs with backend verification and finalization eliminates proxy size bottlenecks and offloads VPS bandwidth for production deployment.

## What Changes

- **Harden `POST /api/v1/sessions/upload-init`:** Validate requested file count (`1..50`), supported standalone audio extensions/types (`.wav`, `.flac`, `.mp3`, `.aiff`), per-file declared size (`<= 250 MB`), and cumulative session size (`<= 500 MB`) before persisting the `UPLOADING` session and issuing unique temporary staging presigned `PUT` URLs (`sessions/<sessionId>/staging/...`). **BREAKING** for callers expecting `presignedUrls[].fileKey` under `/raw/` before finalization.
- **Add `POST /api/v1/sessions/:id/complete-upload`:** Verify ownership, confirm every expected staging object exists in R2 with valid non-zero and bounded actual size (`HeadObject`), extract authoritative duration and channel count from the uploaded audio streams (`GetObject` + `music-metadata`), promote/copy objects to immutable `sessions/<sessionId>/raw/...` keys, delete staging objects, mark tracks `ANALYZED` and session `READY` idempotently.
- **Guard Incomplete `UPLOADING` Sessions & Clean Up Staging Assets:** Block premature `verify-integrity`, `classify`, `diagnose`, `repair`, `audio-sources`, `download`, and `report` actions on `UPLOADING` sessions (`409 Conflict`), clean up staging R2 objects on `deleteSession` and abandoned-session cleanup, and upgrade `verify-integrity` so it checks R2 object presence when inspecting tracks.
- **Upgrade `UploadSessionModal.vue` Direct-to-R2 Flow:** Upload standalone audio files directly from the browser to R2 via `PUT` (isolated client without Bearer token leakage) with real byte-level progress and per-file retry on failure, while keeping `.zip` DAW archives on `/api/v1/sessions/upload-direct` (rejecting mixed `.zip` + loose audio selections).

## Capabilities

### New Capabilities
- `direct-r2-session-upload`: Direct browser-to-object-storage presigned stem upload lifecycle (`upload-init` staging validation, direct R2 `PUT` from UI with per-file retry/progress, idempotent `complete-upload` finalization with R2 metadata inspection, and incomplete-session guards/cleanup).

### Modified Capabilities
<!-- None: upload-dos-and-zip-protection remains intact for /upload-direct (ZIP + legacy direct route) and /api/v1/workbench uploads. -->

## Impact

- **Backend (`backend/src/`):** `sessionRoutes.js`, `sessionController.js`, `sessionService.js`, `config/s3.js` (or copy/head commands via `@aws-sdk/client-s3`), and scheduled/on-demand orphan cleanup helpers.
- **Frontend (`frontend/src/`):** `views/UploadSessionModal.vue`, `stores/` / API helper if isolated `PUT` helper is extracted, plus Vitest tests.
- **Tests (`backend/tests/`, `frontend/tests/`):** `03_ingestion.test.js` (`HP-01` key prefix expectation + new completion/guard/idempotency tests), `21_whitebox_session_controller.test.js`, new/updated frontend modal upload & retry tests.
- **Infrastructure / Deployment:** Requires Cloudflare R2 bucket CORS rule allowing `PUT` from `ALLOWED_ORIGINS` with `Content-Type` header and `ETag` exposed; Audio Workbench (`/separate`, `/split`) and Prisma database schema remain unchanged.
