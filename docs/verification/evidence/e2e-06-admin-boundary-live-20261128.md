# E2E-06 Admin Access Boundary

**Run date:** 2026-11-28 (UTC)
**Status:** Partially executed
**Environment:** User-started local Docker stack; headless Chromium and live PostgreSQL/backend.

## Executed scope

- Registered a disposable `AUDIO_ENGINEER` through the application and requested `/admin/users` directly. The frontend router redirected the engineer to `/dashboard`.
- Called `GET /api/v1/admin/users` with the engineer's application-issued bearer token. The API returned HTTP 403 with the administrator-access-required error.
- Removed the disposable engineer and verified the account was absent.

At the time of this separate role-boundary run, the database contained two active administrator accounts and no disposable administrator credentials were available, so they were left untouched. That run covered only the negative role boundary. Admin search/details, token adjustment, suspension/reactivation, and session revocation were later completed in the separate [admin-management journey](e2e-06-admin-management-live-20261128.md) and passed through the [reusable harness](e2e-harness-e2e-06-live-20261129.md).
