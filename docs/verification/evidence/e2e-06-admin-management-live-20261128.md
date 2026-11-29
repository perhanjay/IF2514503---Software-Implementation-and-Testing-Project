# E2E-06 Live Admin Account-Management Journey

**Run date:** 2026-11-28 (UTC)
**Status:** Passed
**Environment:** User-started local Docker app, PostgreSQL, and Redis; headless Chromium.
**Scope:** Admin search/detail, token-ledger adjustment, suspend/reactivate, target login policy, session revocation, and cleanup. The admin authenticated through the live login API; its returned session was loaded in Chromium to exercise the admin UI. No credential values or response tokens are retained here.

## Execution and results

- Registered a disposable `AUDIO_ENGINEER` target through the application; it began with a 5-token welcome grant.
- Authenticated as the authorized admin, searched for the unique target email in Admin Users, and opened its support drawer.
- Applied a `TOPUP` adjustment of 2 tokens through the UI. The API returned 200; PostgreSQL showed exactly one matching +2 `TOPUP` and a balance of 7.
- Suspended the target with reason `E2E-06 temporary suspension`. The API returned 200 and PostgreSQL showed `SUSPENDED` with the supplied reason. Login with the target credentials returned 403.
- Reactivated the target. PostgreSQL showed `ACTIVE` with the suspension reason cleared; target login returned 200.
- Revoked target sessions through the UI. The API returned 200, and the previously issued target token received HTTP 401 from `/api/v1/auth/me`.
- Final PostgreSQL inspection showed the target `ACTIVE`, balance 7, exactly one +2 adjustment, and one welcome-grant row.
- Deleted the disposable target (including its wallet and ledger rows) and its exact Redis `user:passwordChangedAt:<userId>` revocation key. The target account was confirmed absent. Existing admin accounts were not modified.

All E2E-06 admin-management assertions passed. The separate [role-boundary run](e2e-06-admin-boundary-live-20261128.md) also confirmed that an engineer is redirected from `/admin/users` and receives 403 from the admin users API. The same scope was later rerun through the reusable [E2E-06 harness](e2e-harness-e2e-06-live-20261129.md).
