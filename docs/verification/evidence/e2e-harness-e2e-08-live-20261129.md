# E2E-08 Reusable Harness Run

**Run date:** 2026-11-29 UTC; exact time not retained.
**Command:** `npm run e2e:live -- E2E-08` from `frontend/`
**Environment:** User-started Docker Compose frontend/backend, PostgreSQL, and Redis; headless Chromium; one disposable engineer account.
**Result:** Passed, 7/7 final scenario checks.

| Check | Result and evidence |
|---|---|
| Registration | Passed; disposable engineer received the 5-token welcome balance. |
| Account settings and immutable email | Passed; the settings dialog opened and registered email remained disabled/read-only. |
| Blank profile name | Passed; whitespace-only name was rejected by the UI and did not update the profile. |
| Profile update | Passed; changed display name appeared in local storage and PostgreSQL; wallet balance remained 5. |
| Incorrect current password | Passed; UI rejected the wrong current password and login using the original password still returned HTTP 200. |
| Password change and revocation | Passed; old token received HTTP 401 from `/api/v1/auth/me`; old password login returned HTTP 401; new password login and its `/auth/me` request returned HTTP 200. The Redis revocation key existed before cleanup. |
| Cleanup | Passed; disposable account and its exact Redis revocation key were deleted and confirmed absent. |

An initial run reached the profile update, then an inspection helper failed to import the dependency as `bcrypt`; this project uses `bcryptjs`. The disposable account and revocation key were removed in `finally`. The helper was corrected and the final run passed all seven checks. No product failure was observed in the final run. No full test or coverage suite was run; this supplemental journey is not part of the 598/598 automated-suite baseline. Email reset delivery was not exercised.
