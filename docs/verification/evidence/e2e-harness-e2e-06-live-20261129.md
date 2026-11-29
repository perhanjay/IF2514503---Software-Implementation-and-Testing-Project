# E2E-06 Reusable Harness Run

**Run date:** 2026-11-29 UTC; exact time not retained.
**Command:** `npm run e2e:live -- E2E-06` from `frontend/`
**Environment:** User-started Docker Compose frontend/backend, PostgreSQL, and Redis; two headless Chromium profiles; authorized administrator credentials supplied at runtime through environment variables.
**Target:** One uniquely named disposable `AUDIO_ENGINEER` account; existing administrator accounts were not modified.
**Result:** Passed, 10/10 scenario checks.

| Check | Result and evidence |
|---|---|
| Disposable engineer registration | Passed; application registration created an `ACTIVE` engineer with the 5-token welcome grant. |
| Engineer role boundary | Passed; `/admin/users` redirected to `/dashboard`; `GET /api/v1/admin/users` returned HTTP 403. |
| Authorized administrator login | Passed through the browser login page; admin users directory loaded. |
| Search and account detail | Passed; the admin UI found the disposable engineer and opened its support drawer. |
| Token adjustment and ledger | Passed; one +2 `TOPUP` with the test description persisted, raising balance from 5 to 7. |
| Suspension | Passed; reason persisted, status became `SUSPENDED`, and target login returned HTTP 403. |
| Reactivation | Passed; status returned to `ACTIVE`, reason cleared, and target login returned HTTP 200. |
| Explicit session revocation | Passed; Redis revocation key was present and the previously issued target token received HTTP 401 from `/api/v1/auth/me`. |
| Final account and ledger state | Passed; account remained `ACTIVE`, balance was 7, and exactly one matching adjustment existed. |
| Cleanup | Passed; disposable account and its exact Redis revocation key were deleted and confirmed absent. |

No admin credential, login response, or access token is recorded. This supplemental live browser journey is not part of the 598/598 automated-suite baseline. No full test or coverage suite was run. The role-boundary behavior had also passed a separate earlier live run.
