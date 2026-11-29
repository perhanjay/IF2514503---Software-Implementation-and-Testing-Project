# Design: Direct-to-R2 Presigned Session Upload

## Context

See `proposal.md` for motivation. Currently `SessionService.initSession` already persists an `UPLOADING` session with `PENDING` tracks and issues presigned `PUT` URLs directly against `sessions/<sessionId>/raw/...`, while `UploadSessionModal.vue` posts everything to `POST /api/v1/sessions/upload-direct` (hardened in Wave 2 with diskStorage + streaming, but still passing through Cloudflare Proxy's 100 MB request cap). Meanwhile `verifySession` only reads stored `durationSec` values in PostgreSQL without verifying object existence in R2.

## Goals / Non-Goals

**Goals:**
- Route standalone audio stem uploads (`.wav`, `.flac`, `.mp3`, `.aiff`) from `UploadSessionModal.vue` directly to R2/MinIO via isolated XMLHttpRequest/fetch `PUT` requests with real per-file byte progress and individual file retry.
- Isolate presigned writes inside `sessions/<sessionId>/staging/<trackId>-<sanitizedName>` so unexpired presigned URLs cannot overwrite finalized `/raw/` stems.
- Finalize uploads atomically and idempotently in `POST /api/v1/sessions/:id/complete-upload` with `HeadObjectCommand` size checks, bounded `GetObjectCommand` stream parsing (`music-metadata` `parseStream`), `CopyObjectCommand` promotion to `sessions/<sessionId>/raw/...`, and staging cleanup (`DeleteObjectCommand`).
- Enforce zero Prisma schema migrations (`schema.prisma` already includes `SessionStatus.UPLOADING`, `SessionStatus.READY`, `TrackStatus.PENDING`, `TrackStatus.ANALYZED`, and `Track.originalStorageKey`).

**Non-Goals:**
- Browser-side or R2-to-R2 multipart ZIP extraction (`*.zip` archives remain on `/api/v1/sessions/upload-direct` using Wave 2 diskStorage + ZIP-bomb/slip guards).
- Audio Workbench (`/api/v1/workbench/separate`, `/split`) uploads (separate endpoint/UX; out of scope).
- S3 multipart upload (> 5 GB single-object chunking); single-file limit remains `250 MB` (`PUT` fits well under R2's 5 GB single `PUT` limit).

## Decisions

### 1. Zero-Migration Staging-to-Raw Key Promotion
- **Decision:** Keep `Track.originalStorageKey` in PostgreSQL without adding a new column. During `initSession`, store `sessions/<sessionId>/staging/<trackId>-<sanitizedFileName>` in `originalStorageKey` and sign `PutObjectCommand` for that exact staging key. During `completeUpload`, copy each verified staging object to `sessions/<sessionId>/raw/<timestamp>-<sanitizedFileName>`, update `Track.originalStorageKey`, `durationSec`, `isStereo`, and `status = 'ANALYZED'`, then delete the staging object.
- **Alternative Considered:** Adding a `stagingStorageKey` column in `schema.prisma`. Rejected to avoid production migration complexity when `Track.status` (`PENDING` vs `ANALYZED`) and key prefix (`staging/` vs `raw/`) already distinguish staging vs finalized state unambiguously.
- **Idempotency:** If `completeUpload` is retried when `session.status === 'READY'`, immediately return HTTP `200` with the current session and tracks. If a partial completion crashed after promoting track 1 but before track 2, tracks already marked `ANALYZED` with `/raw/` keys are skipped while remaining `PENDING` `/staging/` tracks are promoted cleanly.

### 2. Bounded Streaming Metadata Extraction from R2
- **Decision:** In `completeUpload`, run `HeadObjectCommand` first to verify object presence and `ContentLength` (`1 <= bytes <= 250 MB`, sum `<= 500 MB`). Next, stream the object via `GetObjectCommand` and inspect headers with `music-metadata`'s `parseStream` (destroying the response stream cleanly after parsing inside `try/finally` so large WAVs don't have to buffer wholly in VPS RAM).
- **Alternative Considered:** Downloading full files to `os.tmpdir()` before `parseFile`. Reading via `parseStream` avoids unnecessary KVM 2 disk I/O for WAV/FLAC/AIFF/MP3 headers while still working reliably for metadata extraction, with a fallback only if stream parsing requires range/temp handling. Wait: note that if `music-metadata` needs duration from trailing chunks on malformed headers or VBR MP3 without Xing header, `parseStream(..., { mimeType, size: contentLength })` handles size-aware duration estimation cleanly.

### 3. Per-File Progress & Isolated `PUT` Client in `UploadSessionModal.vue`
- **Decision:** Extract a lightweight browser upload helper (`frontend/src/utils/presignedUpload.js` or composable) using `XMLHttpRequest` for each presigned `PUT` (giving reliable native `xhr.upload.onprogress` byte events without axios global interceptors injecting Polaris `Authorization: Bearer ...` headers that break S3/R2 signature validation).
- **Alternative Considered:** Axios `fetch` adapter or `fetch()`. Standard `fetch()` does not expose upload `onprogress` across browsers without experimental readable stream request bodies, whereas `XMLHttpRequest` is standard, zero-dependency, supports `abort()`, and avoids global Axios `Authorization` defaults.
- **Retry UX:** Maintain per-file upload state (`queued`, `uploading`, `uploaded`, `failed`) in `UploadSessionModal.vue`. Clicking Retry re-uploads only files with `status === 'failed'` (reusing the active session/URLs if unexpired, or offering fresh re-init if expired), then calls `POST /api/v1/sessions/:id/complete-upload`. Mixed `.zip` + loose audio selections are rejected with an inline Indonesian validation message; `.zip`-only uploads keep calling `/api/v1/sessions/upload-direct`.

### 4. Lifecycle Guards, `verifySession`, & Abandoned Staging Cleanup
- **Decision:** Add a shared guard in `SessionService` rejecting `session.status === 'UPLOADING'` across `verifySession`, `classifySession`, `diagnoseSession`, `repairAuto`, `repairCustom`, `getAudioSources`, `downloadSession`, `downloadReport`, `updateTrackLabel`, `createPair`, `deletePair`, and `finalizeClassification` with HTTP `409 Conflict` (`Unggahan sesi belum selesai. Selesaikan unggahan sebelum memproses sesi.`).
- **Verification & Cleanup:** Upgrade `verifySession` so after confirming `session.status !== 'UPLOADING'`, it performs `HeadObjectCommand` checks on each track's `originalStorageKey` (if S3 rejects missing key, fails integrity clearly). Extend `deleteSession` and add `SessionService.cleanupAbandonedUploads({ maxAgeHours = 24 })` to remove `UPLOADING` sessions older than 24h and delete their `staging/` R2 keys cleanly.

## Risks / Trade-offs

- **[Risk] Cloudflare R2 bucket CORS not configured on initial VPS setup** → Browser `PUT` fails preflight (`OPTIONS`). Mitigation: Document exact R2 CORS JSON (`AllowedMethods: ["GET", "PUT", "HEAD"]`, `AllowedHeaders: ["Content-Type"]`, `ExposeHeaders: ["ETag"]`, `AllowedOrigins: [...]`) in `.env.example`/docs and display a clear actionable error in `UploadSessionModal.vue` if direct `PUT` hits a network/CORS error.
- **[Risk] Presigned URL expires (1 hour) during slow upload before user retries** → `PUT` returns `403`. Mitigation: UI detects `403` from R2 on retry and prompts/re-initializes or refreshes URLs cleanly.
- **[Risk] `tests/03_ingestion.test.js` (`HP-01`) checks `fileKey.startsWith('sessions/<id>/raw/')`** → Updating `initSession` to `staging/` breaks that single assertion unless updated in the same change. Mitigation: Explicitly update `HP-01` and expand `03_ingestion.test.js` with staging + `complete-upload` tests.
