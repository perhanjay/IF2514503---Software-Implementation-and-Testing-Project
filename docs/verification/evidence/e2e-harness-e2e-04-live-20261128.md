# E2E-04 Reusable Harness Run

**Run date:** 2026-11-28 UTC; exact time not retained.
**Command:** `npm run e2e:live -- E2E-04` from `frontend/`
**Environment:** User-started Docker Compose frontend/backend, PostgreSQL, Redis, and MinIO; headless Chromium; real `htdemucs` model.
**Fixture:** Deterministic 2.80-second, 48 kHz, stereo PCM WAV generated for the run.
**Result:** Passed, 8/8 scenario checks.

| Check | Result and evidence |
|---|---|
| Registration and test wallet | Passed; registration grant plus ledger-consistent +3 `TOPUP` produced starting balance 8. |
| Separation submission and charge | Passed; API returned 202, job ID `d7a44caf-5a19-4aaf-979e-a1567cf13956`, charged 5 tokens, and showed balance 3. |
| Real Demucs output | Passed; outputs were vocals, drums, bass, and other, each 2.80 sec; exactly one -5 `DEDUCTION` referenced the job. |
| Browser preview | Passed; Chromium decoded all four stem buffers and synchronized playback started. All displayed durations were 2.80 sec. |
| Default WAV ZIP export | Passed; browser received HTTP 200 `application/zip`, 1,485,992 bytes, `PK` signature, and exactly `bass.wav`, `drums.wav`, `other.wav`, `vocals.wav`. |
| Invalid handoff | Passed; a handoff containing `invalid-stem` returned HTTP 400. |
| Valid Studio handoff | Passed; PostgreSQL showed one READY session with four tracks at 48 kHz; wallet remained 3. |
| Cleanup | Passed; removed the account, Redis job record, and all nine source/output/copied MinIO objects; follow-up checks confirmed each absent. |

The initial generated WAV was placed under `/tmp`, which the Chromium sandbox exposed as a zero-byte upload. The fixture was moved to a temporary directory under `sample-stems/`, after which the browser read it and the complete scenario passed. The temporary fixture directory is removed in `finally`. No production code or full test/coverage suite was changed or run.
