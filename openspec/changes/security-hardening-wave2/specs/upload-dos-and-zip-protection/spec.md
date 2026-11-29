# Upload DoS and ZIP Bomb Protection Specification

## Purpose

Prevent backend Out-Of-Memory (OOM) crashes and archive-expansion attacks across multitrack session ingestion (`upload-direct`) and Audio Workbench uploads (`/separate`, `/split`).

## ADDED Requirements

### Requirement: Disk-backed bounded Multer uploads with guaranteed cleanup
Both `sessionRoutes.js` (`upload-direct`) and `workbenchRoutes.js` (`/separate`, `/split`) SHALL use `multer.diskStorage` backed by `os.tmpdir()` instead of `memoryStorage()`, enforcing file-count, per-file size, and cumulative request payload limits (`500 MB` max total per `upload-direct` request, `250 MB` max per file; `100 MB` max for `workbench`), and guaranteeing deletion of all temporary files after request completion or error.

#### Scenario: Oversized or excessive multi-file upload is rejected and temp files removed
- **WHEN** a client uploads files exceeding per-file, file-count, or cumulative request size limits
- **THEN** the server SHALL reject the upload with HTTP 400/413 and leave zero orphaned temporary files in `os.tmpdir()`

### Requirement: ZIP bomb and zip-slip guards on archive ingestion
When inspecting `.zip` uploads in `SessionService.uploadDirect`, the server SHALL inspect entry metadata before decompressing and verify actual decompressed sizes afterwards, rejecting archives that exceed `50` audio entries, `200` total entries, `500 MB` cumulative uncompressed size, `250 MB` per entry, a `20:1` compression ratio (when uncompressed size > `10 MB`), or contain path-traversal (`..` or rooted) entry names.

#### Scenario: ZIP bomb or traversal entry is rejected before heap exhaustion
- **WHEN** an uploaded ZIP archive has a compression ratio exceeding `20:1` (with > 10 MB payload), cumulative uncompressed bytes above `500 MB`, or an entry containing `../`
- **THEN** `uploadDirect` SHALL throw HTTP 400 without retaining extracted audio in memory or storing partial objects in S3
