E2E-01 live browser journey — 2026-11-28 UTC
Environment: running Docker app at localhost:5174; backend API/PostgreSQL/Redis/MinIO containers healthy; headless Chromium with a fresh temporary profile; registration and DB assertions performed against the live stack.
Browser driver: the initial run used a one-off Chrome DevTools Protocol script with installed Chromium and Node.js. At that time no project E2E dependency or harness existed; E2E-01 was later migrated to the reusable runner documented in [the harness run evidence](e2e-harness-e2e-01-live-20261128.md).

Disposable account: e2e-1795865416602-400d8950@polaris-test.local

1. Register: PASS
   Route: /dashboard
   Heading: Studio Workspace
   Browser balance: 5
   Authenticated user: e2e-1795865416602-400d8950@polaris-test.local

2. Reload and restore session: PASS
   Route: /dashboard
   Heading: Studio Workspace
   Browser balance after reload: 5
   Persisted authenticated user: e2e-1795865416602-400d8950@polaris-test.local

3. PostgreSQL wallet/grant assertion: PASS
   Wallet balance: 5
   WELCOME_GRANT rows: 1
   Sum of WELCOME_GRANT amounts: 5

4. Cleanup: PASS
   Deleted the exact disposable account after assertions.
   Follow-up PostgreSQL query: {"testAccountPresent":false}

Result: E2E-01 passed for registration, usable dashboard access, reload persistence, wallet balance, and single welcome-grant persistence. This focused supplemental browser run is not included in the 598/598 full-suite aggregate. E2E-02 through E2E-06 were subsequently executed as supplemental live browser journeys and later migrated to the reusable harness.
