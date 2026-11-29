# direct-r2-session-upload Specification

## Purpose

Enable standalone multitrack audio stems to upload directly from the browser to private object storage (Cloudflare R2 / MinIO S3) via scoped staging presigned URLs, followed by backend object verification, audio metadata extraction, promotion to immutable session keys, and session lifecycle guards.

## Requirements

### Requirement: Validated presigned staging initialization for standalone audio stems
`POST /api/v1/sessions/upload-init` SHALL validate file count (`1..50`), supported standalone audio formats (`.wav`, `.flac`, `.mp3`, `.aiff`), positive per-file declared size (`<= 250 MB`), and cumulative session size (`<= 500 MB`) before creating an `UPLOADING` session and returning unique staging presigned `PUT` URLs with a bounded expiry.

#### Scenario: Mixed archives or oversized metadata are rejected before issuing presigned URLs
- **WHEN** an authenticated audio engineer submits `upload-init` with an `.zip` file, an unsupported extension, more than `50` files, a file above `250 MB`, or total size above `500 MB`
- **THEN** the API SHALL return HTTP `400` without creating any session, track record, or presigned URL

#### Scenario: Valid standalone stems receive isolated staging presigned URLs
- **WHEN** an authenticated audio engineer submits valid metadata for `1..50` supported standalone audio files within all size caps
- **THEN** the API SHALL create a session in `UPLOADING` status, create `PENDING` track records, and return unique staging presigned `PUT` URLs targeting `sessions/<sessionId>/staging/...`

### Requirement: Authenticated ownership-checked upload completion with R2 verification and metadata extraction
`POST /api/v1/sessions/:id/complete-upload` SHALL verify session ownership, verify each track object's existence and bounded non-zero size (`<= 250 MB`, total `<= 500 MB`) in object storage, inspect audio metadata (`durationSec`, `isStereo`, sample rate/validity), promote valid objects to immutable `sessions/<sessionId>/raw/...` keys while removing staging objects, mark tracks `ANALYZED`, and transition the session to `READY` idempotently.

#### Scenario: Completion succeeds idempotently when all staged stems are valid audio
- **WHEN** the session owner calls `complete-upload` after all staging objects have been uploaded via `PUT`
- **THEN** the server SHALL validate sizes and audio headers from object storage, copy stems to `sessions/<sessionId>/raw/...`, delete staging objects, mark tracks `ANALYZED`, set session status to `READY` with HTTP `200`, and return the same `READY` session if called again

#### Scenario: Missing, oversized, or corrupted staged objects prevent finalization
- **WHEN** `complete-upload` is invoked while any expected staging object is missing, zero-byte, exceeds size bounds, or fails audio metadata parsing
- **THEN** the server SHALL keep the session unfinalized (or fail cleanly with HTTP `400`), report the failing track identifier/name, and refrain from marking tracks `ANALYZED` or the session `READY`

### Requirement: Incomplete upload lifecycle guards, integrity verification, and abandoned staging cleanup
Downstream studio endpoints (`verify-integrity`, `classify`, `pairs/ai`, `diagnose`, `repair-auto`, `repair-custom`, `audio-sources`, `download`, `report`) SHALL reject sessions in `UPLOADING` status, `verify-integrity` SHALL confirm R2 object presence when inspecting tracks, and deleting or purging abandoned `UPLOADING` sessions SHALL delete orphaned staging objects from object storage.

#### Scenario: Downstream actions reject unfinalized sessions while deletion cleans staging objects
- **WHEN** a user invokes classification, diagnosis, repair, or audio streaming on a session still in `UPLOADING` status, or deletes an abandoned `UPLOADING` session
- **THEN** studio processing endpoints SHALL return HTTP `409 Conflict`, and deleting the session SHALL remove its staging objects from object storage

### Requirement: Browser direct-to-R2 upload with byte progress and per-file retry
The multitrack upload UI SHALL send standalone audio stems directly to the returned presigned `PUT` URLs using an isolated HTTP request without injecting global Authorization headers, report cumulative byte upload progress, allow retrying only failed individual files, and keep `.zip` archive uploads routed through `/api/v1/sessions/upload-direct` while rejecting mixed `.zip` plus loose-audio selections.

#### Scenario: Single failed stem can be retried without re-uploading completed stems
- **WHEN** a user uploads 3 standalone WAV stems via the upload dialog and stem #2 fails its `PUT` request to object storage while stems #1 and #3 succeed
- **THEN** the UI SHALL retain stems #1 and #3 as completed, allow retrying only stem #2, and call `complete-upload` only once all stems succeed
