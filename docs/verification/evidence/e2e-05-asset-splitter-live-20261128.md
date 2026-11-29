# E2E-05 Live Asset Splitter Journey

**Run date:** 2026-11-28 (UTC)
**Status:** Passed
**Environment:** User-started local Docker stack (frontend, backend, PostgreSQL, Redis, MinIO); headless Chromium driven through Chrome DevTools Protocol.
**Scope:** E2E-05 asset splitting, export formats, ownership enforcement, wallet persistence, and test-data cleanup. This supplemental browser journey is not part of the 598/598 automated-suite baseline.

## Test data and execution

- Registered two disposable `@polaris-test.local` audio-engineer accounts through the application API. The owner account received the normal 5-token welcome balance.
- Loaded a generated 2.80-second stereo, 48 kHz PCM WAV with three separated tone bursts into Asset Splitter.
- Confirmed the UI detected three regions. Renamed them to `e2e05_intro`, `e2e05_middle`, and `e2e05_outro`, selected a 30 ms fade, and ran the split.
- Confirmed `POST /api/v1/workbench/split` returned HTTP 200. A PostgreSQL/Redis inspection showed three named assets in the split manifest, exactly one `-3` `DEDUCTION`, and a remaining wallet balance of 2.
- Requested the split ZIP as the second account; the API returned HTTP 403 with the owner-access-denied response.
- From the owner's browser session, downloaded MP3 320 kbps and FLAC 24-bit ZIPs. Both returned HTTP 200 and `application/zip` with ZIP `PK` signatures.

## Export evidence

| Format | ZIP bytes | SHA-256 | Verified entries |
|---|---:|---|---|
| MP3 320 kbps | 19,706 | `eb46c7f3b282160823efd6bec709d9d4f5e45fbc01e04b6690fe5678fc555deb` | `e2e05_intro.mp3`, `e2e05_middle.mp3`, `e2e05_outro.mp3` |
| FLAC 24-bit | 12,157 | `4abf6c1199c77eafc0b8e75112c19cf4e58ccb612078ffb9f3f7881eabcbe84d` | `e2e05_intro.flac`, `e2e05_middle.flac`, `e2e05_outro.flac` |

Both ZIPs were opened with Python's `zipfile` reader; each contained exactly the three expected asset names and the selected extension.

## Cleanup and limits

Deleted both disposable accounts, the Redis split manifest, and all four MinIO objects under the owner-specific split prefix (one source plus three outputs). Follow-up checks confirmed both accounts were absent, the exact Redis manifest key was absent, the owner-specific MinIO prefix was empty, and all four S3 keys returned not-found. No production code or automated test files were changed. This historical one-off live browser run was later repeated successfully through the reusable harness; see [the harness evidence](e2e-harness-e2e-05-live-20261128.md). It does not exercise E2E-04 separation.
