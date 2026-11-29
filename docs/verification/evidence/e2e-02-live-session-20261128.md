# E2E-02 Live Studio Preparation Journey

**Run time:** 2026-11-28 11:56 UTC  
**Environment:** User's live Docker frontend, backend, PostgreSQL, Redis, and MinIO; headless Chromium with a fresh profile.  
**Fixture:** `sample-stems/polaris_multitrack_session_passed.zip` (8 WAV stems).  
**Driver:** Focused one-off Chromium DevTools Protocol run; no E2E dependency was added. The run is supplemental and not included in the 598/598 full-suite aggregate.

This evidence predates the reusable harness. The same journey was later migrated and passed through it; see [reusable harness evidence](e2e-harness-e2e-02-live-20261128.md).

## Browser journey

| Step | Result | Evidence |
|---|---|---|
| Register disposable engineer | Passed; browser balance showed 5 tokens | `POST /api/v1/auth/register` returned 201; `GET /api/v1/auth/me`, wallet details, and session list returned 200 |
| Upload sample ZIP | Passed; UI showed 8 stems | `POST /api/v1/sessions/upload-direct` returned 201; session ID `d343530d-da4e-4f09-8f78-7562d5f9f637` |
| Verify integrity | Passed | Dashboard showed `Integritas Sesi: PASSED` and uniform 48.0 kHz; verify API returned 200 |
| Classify and find pairs | Passed | Classify API returned 200; UI showed 3 detected pairs |
| Correct instrument label | Passed | Track label API returned 200; `01_Kick_In.wav` saved with label `Drums: Kick` |
| Finalize and diagnose | Passed | Finalize and diagnose APIs returned 200; dashboard showed `Audit 64/100` and `Kritis & Butuh Perbaikan Fasa` |
| Reload and inspect persistence | Passed | Dashboard restored the session with `Audit 64/100` and 8 stems |

## PostgreSQL assertions

- Session status: `READY`
- Health score: `64.1`
- Tracks: 8
- Tracks with persisted AI classifications: 8
- Tracks with diagnostic rows: 8
- Detected track pairs: 3
- `01_Kick_In.wav` instrument label: `Drums: Kick`

## Cleanup

- Deleted the disposable account and its cascading session data.
- Deleted all 8 S3 objects and confirmed all 8 were absent with follow-up HEAD checks.
- Follow-up account lookup confirmed the test account was absent.

## Finding resolved during the journey

The dashboard already had a `handleVerify` implementation and rendered the verification result banner, but provided no visible control to invoke it. A “Verifikasi Integritas” button was added to the session actions and was exercised successfully in this run.

The health score of 64.1 is the observed output for this known anomalous fixture. The workflow completed successfully; no product defect was inferred from that expected diagnostic result.
