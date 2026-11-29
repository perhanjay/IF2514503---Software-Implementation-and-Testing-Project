# Reusable Harness — E2E-01 Live Registration

**Run date:** 2026-11-28 (UTC)
**Status:** Passed
**Command:** `npm run e2e:live -- E2E-01` from `frontend/`
**Environment:** User-started Docker Compose stack; Chromium; live frontend and PostgreSQL.

## Results

- Chromium registered a disposable engineer and reached the usable Studio Workspace dashboard.
- The UI showed the initial 5-token balance and retained the user session and balance after page reload.
- PostgreSQL showed balance 5 and exactly one +5 `WELCOME_GRANT`.
- The harness deleted the disposable account and confirmed it was absent.

All four harness checks passed. This is supplemental live browser evidence and is not part of the 598/598 automated-suite aggregate. E2E-02 through E2E-06 were subsequently migrated into the reusable harness.
