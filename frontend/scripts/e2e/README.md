# Live browser E2E harness

The harness uses Chromium's DevTools Protocol through the `ws` package already declared in the frontend development dependencies. It creates a fresh browser profile for each scenario and removes it afterward. Scenarios create uniquely named disposable accounts and must clean them up in `finally` blocks.

Prerequisites: start the Docker Compose services, make the frontend reachable, and install frontend dependencies. From `frontend/`, run:

```bash
npm run e2e:live -- E2E-01
```

Configuration:

- `POLARIS_FRONTEND_URL` defaults to `http://localhost:5174`.
- `POLARIS_CHROMIUM_BIN` overrides the default `/snap/bin/chromium` executable.

The reusable browser session and backend helper live beside the scenario modules. Add a scenario entry to `run.mjs` and implement it under `scenarios/`. E2E-01 checks registration, reload persistence, the PostgreSQL welcome grant, and account cleanup. E2E-02 checks ZIP upload, integrity verification, classification/pair detection, manual label correction, DSP diagnosis, reload persistence, and cleanup. E2E-03 checks a test-only wallet top-up, repair, A/B and mono controls, ZIP/PDF responses and signatures, ledger entries, and cleanup of original/repaired S3 objects. E2E-04 checks real `htdemucs` separation, alignment, browser preview, WAV ZIP export, invalid/valid Studio handoff, wallet state, and cleanup of database/Redis/S3 data. E2E-05 checks three-region splitting, wallet debit, cross-user denial, MP3/FLAC ZIP contents, and removal of account/Redis/S3 data. E2E-06 checks engineer denial, admin search/detail, token-ledger adjustment, suspend/reactivate policy, login/session revocation, and cleanup. E2E-07 checks admin transaction search, type filtering, empty/reset behavior, account-detail navigation, and cleanup. E2E-08 checks account settings, immutable email, profile validation/update, wrong-current-password rejection, password change, old-session revocation, credential rotation, and cleanup. E2E-09 checks the daily wallet claim, incoming-credits ledger filter, repeated-claim denial, and account/ledger cleanup. E2E-10 creates a pending sandbox checkout order, verifies amount/status and no wallet credit, and cleans up without settling payment. Set `POLARIS_E2E_ADMIN_EMAIL` and `POLARIS_E2E_ADMIN_PASSWORD` for E2E-06 and E2E-07.
