# direct-r2-workbench-upload Specification

## Purpose

Eliminate double-hop proxy/server uploads in Audio Workbench by allowing authenticated audio engineers to upload source audio directly from the browser to scoped object storage (Cloudflare R2 / MinIO S3) via presigned `PUT` URLs before invoking `/separate` or `/split`.

## Requirements

### Requirement: Validated presigned upload initialization for Audio Workbench
`POST /api/v1/workbench/upload-init` SHALL authenticate the audio engineer, validate `fileName` extension (`.wav`, `.flac`, `.mp3`), MIME type (allowing `audio/*` or `application/octet-stream`), and declared file size (`1 byte .. 100 MB`), and return a unique scoped staging key (`workbench/<userId>/staging/<uploadId>-<safeName>`) along with a time-limited presigned `PUT` URL (`expiresIn: 3600`) without deducting tokens.

#### Scenario: Valid audio metadata receives a presigned Workbench upload URL without charging tokens
- **WHEN** an authenticated audio engineer submits `POST /api/v1/workbench/upload-init` with `{ fileName: "mix.wav", size: 42000000, contentType: "audio/wav" }`
- **THEN** the API SHALL return HTTP `200` with `{ uploadId, storageKey, uploadUrl, contentType }` targeting `workbench/<userId>/staging/...` and leave wallet balance unchanged

#### Scenario: Oversized or unsupported Workbench upload metadata is rejected upfront
- **WHEN** a user submits `POST /api/v1/workbench/upload-init` with an unsupported extension (e.g. `.zip` or `.exe`), zero/negative size, or size above `100 MB`
- **THEN** the API SHALL return HTTP `400` without issuing any presigned URL

### Requirement: Storage-key-backed execution for Workbench separation and splitting with ownership and metadata verification
`POST /api/v1/workbench/separate` and `POST /api/v1/workbench/split` SHALL accept a `sourceStorageKey` JSON payload (while retaining bounded `multipart/form-data` fallback), enforce `workbench/<userId>/` prefix ownership without `..`, and verify S3 object existence, size (`<= 100 MB`), and audio metadata before deducting tokens.

#### Scenario: Direct-to-R2 separation succeeds using verified sourceStorageKey without multipart upload
- **WHEN** an authenticated user uploads an audio file directly to the presigned `PUT` URL and submits `POST /api/v1/workbench/separate` with `{ sourceStorageKey, fileName }`
- **THEN** the server SHALL verify object presence/size/audio headers in S3/R2, deduct `5` tokens atomically, enqueue the separation job (`202 Accepted`), and complete separation without the audio file ever passing through Express Multer disk storage

#### Scenario: Cross-user or tampered sourceStorageKey is rejected with 403 before token deduction
- **WHEN** User B submits `POST /api/v1/workbench/separate` or `/split` with a `sourceStorageKey` belonging to User A or containing `../`
- **THEN** the server SHALL reject the request with HTTP `403` without inspecting S3 or deducting tokens

#### Scenario: Missing or corrupt staged object fails cleanly without deducting tokens
- **WHEN** a user submits `sourceStorageKey` for an object that was never uploaded to S3/R2 or fails audio header parsing
- **THEN** the server SHALL return HTTP `400` and leave wallet balance unchanged

### Requirement: Workbench UI direct-to-R2 upload flow with byte progress
When starting Stem Separation (`StemSeparatorTab`) or splitting a local file (`AssetSplitterTab`), the frontend `useWorkbenchStore` SHALL request `POST /api/v1/workbench/upload-init`, upload the file directly to `uploadUrl` via `uploadFileToPresignedUrl` (without global `Authorization` headers) while reporting upload percentage, and then trigger `/separate` or `/split` with `sourceStorageKey`.

#### Scenario: Browser uploads Workbench file directly to R2/S3 and tracks byte progress
- **WHEN** a user selects a local WAV/FLAC/MP3 file in Stem Separator or Asset Splitter and starts processing
- **THEN** the browser SHALL execute `upload-init` → direct presigned `PUT` → JSON `/separate` or `/split`, displaying upload progress before transitioning to worker processing status
