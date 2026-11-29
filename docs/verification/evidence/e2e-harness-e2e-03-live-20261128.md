# E2E-03 Reusable Harness Run

**Run date:** 2026-11-28 UTC; exact time not retained.
**Command:** `npm run e2e:live -- E2E-03` from `frontend/`
**Environment:** User-started Docker Compose frontend/backend, PostgreSQL, Redis, and MinIO; fresh headless Chromium profile.
**Fixture:** `sample-stems/polaris_multitrack_session_passed.zip` (8 WAV stems).
**Result:** Passed, 8/8 scenario checks.

| Check | Result and evidence |
|---|---|
| Seed test-only token top-up | Passed; a PostgreSQL transaction added +2 `TOPUP` tokens and left balance 7. No payment provider was called. |
| Classify and diagnose | Passed; all eight tracks classified, three pairs persisted, health score 64.1, and eight diagnostic rows persisted. |
| Auto repair and ledger | Passed; session became `REPAIRED`, all eight repaired tracks had separate repaired storage keys, exactly one -5 `DEDUCTION` existed, no `REFUND` existed, and balance was 2. |
| A/B source selection | Passed; both `A: Audio Asli` and `B: Hasil Perbaikan` reached `aria-pressed=true`. |
| Mono check | Passed; `Mono Check (L+R)` toggled on and off. |
| Repaired ZIP | Passed; browser received HTTP 200 `application/zip`, 1,781,092 bytes, beginning with `PK`. |
| Diagnostic PDF | Passed; browser received HTTP 200 `application/pdf`, 8,703 bytes, beginning with `%PDF-`; exactly one -2 report `DEDUCTION` existed and balance was 0. |
| Cleanup | Passed; deleted the disposable account and verified all 16 original and repaired S3 keys absent. |

During harness development, an immediate DOM assertion was changed to wait for Vue's `aria-pressed` update. Chromium's download directory also did not capture the application's Blob-backed downloads, so the final scenario inspects the actual HTTP response bodies through DevTools Protocol. Earlier attempts cleaned up their account and all 16 objects. The final run passed. No product code or full test/coverage suite was changed or run.
