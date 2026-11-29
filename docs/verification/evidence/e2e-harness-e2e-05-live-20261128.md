# E2E-05 Reusable Harness Run

**Run date:** 2026-11-28 UTC; exact time not retained.
**Command:** `npm run e2e:live -- E2E-05` from `frontend/`
**Environment:** User-started Docker Compose frontend/backend, PostgreSQL, Redis, and MinIO; two fresh headless Chromium profiles.
**Fixture:** Deterministic 2.80-second, 48 kHz stereo WAV containing three separated tone bursts.
**Result:** Passed, 6/6 scenario checks.

| Check | Result and evidence |
|---|---|
| Load and edit regions | Passed; UI detected three regions, renamed them to `e2e05_intro`, `e2e05_middle`, `e2e05_outro`, and accepted a 30 ms fade. |
| Split persistence and wallet | Passed; API returned 200; Redis manifest held the three named assets, each 0.52 sec; exactly one -3 `DEDUCTION` left the owner with balance 2. |
| Cross-user authorization | Passed; the second account's ZIP request returned HTTP 403. |
| MP3 320 kbps ZIP | Passed; HTTP 200 `application/zip`, `PK` signature, 19,836 bytes, entries exactly `e2e05_intro.mp3`, `e2e05_middle.mp3`, `e2e05_outro.mp3`. |
| FLAC 24-bit ZIP | Passed; HTTP 200 `application/zip`, `PK` signature, 15,904 bytes, entries exactly `e2e05_intro.flac`, `e2e05_middle.flac`, `e2e05_outro.flac`; wallet remained 2. |
| Cleanup | Passed; deleted both disposable accounts and the Redis manifest, then verified the source and three output S3 objects absent. |

The first attempts selected the hidden file input in the mounted but inactive separator tab. The harness now targets the file input inside the splitter dropzone label; no product behavior was changed. Failed attempts removed their disposable accounts and created no split objects. The passing run is supplemental browser evidence and is not included in the 598/598 automated-suite total. No full test or coverage suite was run.
