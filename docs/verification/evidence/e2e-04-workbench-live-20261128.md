# E2E-04 Live Workbench-to-Studio Journey

**Run date:** 2026-11-28 (UTC)
**Status:** Passed after the live follow-up covered preview, ZIP export, and invalid-stem rejection.
**Environment:** User-started Docker Compose services; Chromium; PostgreSQL, Redis, MinIO; backend running with `POLARIS_FAST_STEM_MODE` unset and the `htdemucs` model available.
**Test data:** Disposable engineer; deterministic 2.80-second stereo WAV; ledger-consistent +3 `TOPUP` seed in addition to the +5 welcome grant.

## Execution and results

- Registered a disposable engineer through the UI. Registration created the 5-token welcome balance and grant.
- Added a controlled +3 test `TOPUP` through `WalletService`; the starting wallet balance was 8.
- Uploaded `e2e04_synthetic_mix.wav` through the Workbench UI. The separation endpoint returned HTTP 202 and job polling returned HTTP 200.
- Real `htdemucs` inference completed. The UI displayed the four expected stems: vocals, drums, bass, and other. All four were 2.80 seconds, within the 0.1-second alignment limit.
- Sent the aligned stems to Studio Workspace through the UI. The API returned HTTP 201; PostgreSQL showed a `READY` session with four tracks.
- The ledger contained the expected single -5 stem-separation `DEDUCTION`; the post-separation balance was 3.
- Cleanup deleted the disposable account and its cascading session/track rows, removed the Redis workbench job record, and removed all nine source/output MinIO objects. Follow-up checks confirmed the account and job were absent and each object was missing.

## Follow-up: preview, export, and negative handoff

A second disposable account repeated the 2.80-second real Demucs job and extended the browser journey:

- The Workbench loaded and decoded all four audio buffers; pressing **Putar Semua** started synchronized playback. Each output remained 2.80 seconds.
- The UI ZIP export request returned HTTP 200 with `application/zip`. The authenticated archive response was 1,267,164 bytes, began with the ZIP `PK` signature, and contained exactly `bass.wav`, `drums.wav`, `other.wav`, and `vocals.wav`.
- A live `send-to-session` request containing an invalid stem name returned HTTP 400. The subsequent valid UI handoff returned HTTP 201 and created the expected READY session with four tracks; PostgreSQL showed exactly one session for the disposable user.
- Cleanup removed the disposable user/session, Redis job record, and all nine MinIO objects; the account and job were absent and every object returned not-found.

The real browser flow now covers submission, polling, four-stem output/alignment, charging, audio preview, default WAV ZIP export, invalid-name rejection, valid Studio handoff, and cleanup. Duration-mismatch rejection is covered by the existing [API-COV-033 workbench test](../../../backend/tests/13_audio_workbench.test.js) and [full backend evidence](backend-final-coverage-post-wb-batch.log); that branch was not separately re-created in this live browser run. This historical one-off run was later migrated into the reusable browser harness; both are supplemental and excluded from the 598/598 automated-suite total. See [harness run evidence](e2e-harness-e2e-04-live-20261128.md).
