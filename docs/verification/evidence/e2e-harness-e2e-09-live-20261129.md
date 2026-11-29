# E2E-09 Reusable Harness Run

**Run date:** 2026-11-29 UTC; exact time not retained.
**Command:** `npm run e2e:live -- E2E-09` from `frontend/`
**Environment:** User-started Docker Compose frontend/backend and PostgreSQL; headless Chromium; one disposable engineer.
**Result:** Passed, 6/6 scenario checks.

| Check | Result and evidence |
|---|---|
| Registration and initial wallet | Passed; the engineer began with balance 5 and one welcome grant. |
| Billing page | Passed; wallet and transaction ledger loaded. |
| First daily claim | Passed; UI success feedback appeared, balance moved to 7, and PostgreSQL showed exactly one +2 `WELCOME_GRANT` with `[Klaim Harian] Jatah Token Gratis`. |
| Incoming-credit ledger filter | Passed; `Token Masuk` filter showed the daily claim. |
| Repeated same-day claim | Passed; UI showed the already-claimed error; balance remained 7 and exactly one matching claim row remained. |
| Cleanup | Passed; the disposable account and all associated transaction rows were removed and confirmed absent. |

This live journey verifies the successful first claim and repeated same-day denial. The exact 23h59m/24h boundary remains separately evidenced by the controlled-clock backend regression. No Midtrans checkout or webhook was invoked. This supplemental browser journey is not part of the 598/598 automated-suite baseline; no full test or coverage suite was run.
