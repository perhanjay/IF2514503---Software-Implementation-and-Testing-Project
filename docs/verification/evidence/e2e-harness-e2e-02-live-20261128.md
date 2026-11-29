# E2E-02 Reusable Harness Run

**Run date:** 2026-11-28 UTC; exact time not retained.
**Command:** `npm run e2e:live -- E2E-02` from `frontend/`
**Environment:** User-started Docker Compose frontend/backend, PostgreSQL, Redis, and MinIO; fresh headless Chromium profile.
**Fixture:** `sample-stems/polaris_multitrack_session_passed.zip` (8 WAV stems).
**Result:** Passed, 8/8 scenario checks.

| Check | Result and evidence |
|---|---|
| Register and reach dashboard | Passed; disposable engineer account reached the dashboard. |
| Upload ZIP and persist tracks | Passed; PostgreSQL showed one `READY` session with 8 tracks. Session ID was `5fc5ef5b-ab40-47a6-afb7-fc3940d32ae4`. |
| Verify session integrity | Passed; the UI reported `Integritas Sesi: PASSED`. |
| Classify and detect pairs | Passed; all 8 tracks had persisted AI labels and 3 pairs were persisted. |
| Correct a track label | Passed; `01_Kick_In.wav` was changed to `Drums: Kick` and verified in PostgreSQL. |
| Run DSP diagnostics | Passed; session remained `READY`, health score was 64.1, and all 8 tracks had diagnostic rows. |
| Reload persistence | Passed; dashboard restored the session, audit score, and track list after reload. |
| Cleanup | Passed; deleted the disposable account and verified all 8 uploaded S3 keys were absent. |

One initial harness attempt timed out while waiting for a combined DOM condition after classification, then successfully cleaned up its account and 8 objects. The runner was adjusted to synchronize on persisted AI labels and separately assert the visible pair result. The final run above passed. This was a harness synchronization correction; no product code changed, and no full test or coverage suite was run.
