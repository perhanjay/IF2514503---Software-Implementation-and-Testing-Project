# Regression Report

**Assessment date:** 2026-11-28

## Executed regression baseline

| Suite | Command | Result | Scope |
|---|---|---|---|
| Worker | `python -m pytest tests/` from `worker/` | 189 passed, 1 warning | AI including Hugging Face local/remote fallbacks, DSP including phase-delay regression, repair, workbench export/trim/separator paths, CLI, health-score, signal-metrics, and orchestration paths |
| Backend | `npm run test:coverage` from `backend/`, against running PostgreSQL/Redis/MinIO services (API-COV-033) | 335 passed, 0 failed, 0 cancelled, across 79 suites | API, integration, auth/reset anti-replay, wallet rollback/concurrency and exact daily-claim boundary, direct-upload S3/DB cleanup, owner-denied signer suppression, repair worker-failure refund/status recovery, session lifecycle, workbench validation/storage/refund/timeout/export, PDF reports, admin, and focused white-box branches |
| Frontend | `npm run test:coverage` from `frontend/` | 74 cases passed across 10 files | Login/register/billing/admin view flows, auth/workbench-store behavior, formatter behavior, Web Audio A/B switching/playback error/cleanup, polling 401/403/retry threshold, waveform peak utilities, selected audio components, and Goniometer behavior |

Coverage baselines: backend 98.77% lines / 91.70% branches / 95.56% functions; worker 96.35% statements / 96.31% branches; frontend 21.54% lines / 21.06% statements / 15.76% branches / 16.07% functions. The latest cross-runtime execution total is 598/598 (backend 335, worker 189, frontend 74). Full details and file scope are in [CODE_COVERAGE_REPORT.md](CODE_COVERAGE_REPORT.md).

The white-box catalog reconciles to 72/72 Passed for its scoped objectives, with the OS-specific, defensive/unreachable, import-fallback, email-delivery, browser E2E, provider, and deployment gaps recorded as residual risks.

The latest verification batch made a product correction to `SessionService.uploadDirect` for best-effort cleanup after failure and tightened the daily claim cutoff to permit a claim exactly 24 hours after the previous claim. Targeted regression tests passed before the final coverage runs. Test configuration includes worker path resolution, and all three runtimes have coverage commands. A vulnerable transitive frontend dependency was updated to its fixed compatible version; npm audit reported zero vulnerabilities. These results are a regression baseline, not proof of exhaustive correctness.

An earlier 2026-11-28 attempt was blocked because Docker was stopped; it is retained as infrastructure evidence (API-ENV-002). After the user restarted Docker, API-COV-009 through API-COV-028 completed successfully against the live services; the latest run includes lifecycle and wallet integrity cases, workbench Redis handling, zero-duration input rejection, non-404 S3 read failure propagation, MP3 format detection and minimum-bitrate auto-export, unsupported-metadata WAV fallback, worker timeout refund, both upload-size guards, split/download/handoff/parser guards, worker spawn and malformed-output failure/refunds, missing S3 object handling, debit-failure cleanup, and PDF report tests. See the [execution report](TEST_EXECUTION_REPORT.md).

## Reproduction procedure

1. Start isolated PostgreSQL, Redis, and MinIO services. Never target the regular development database: test cleanup removes all `@polaris-test.local` users and the guest account.
2. Apply tracked schema migrations to the disposable database with `npx prisma migrate deploy`.
3. Create the expected `polaris-audio-stems` bucket in disposable MinIO.
4. Set `DATABASE_URL`, Redis host/port, MinIO internal endpoint, public URL expected by existing assertions, test access keys, and bucket name only for the test process. Do not modify or print `.env` values.
5. Run backend tests serially with `npm test` or `npm run test:coverage`; run worker tests with `pytest tests/` or the `pytest-cov` command in [CODE_COVERAGE_REPORT.md](CODE_COVERAGE_REPORT.md); run frontend tests with `npm test` or `npm run test:coverage`.
6. Preserve the raw terminal output, command, timestamp, environment identifier, exit code, and any failing test IDs in [test execution report](TEST_EXECUTION_REPORT.md).

## Change-to-regression policy

For each confirmed defect, record a defect ID and the failing test/evidence first. Add a focused regression case that asserts intended behavior, make a minimal correction, run that case, then rerun the affected suite and relevant cross-layer suite. Update the defect report and this report with before/after results. Do not weaken an assertion to clear a failure. A failed run caused by test infrastructure must be corrected and rerun before classifying product behavior.

## Current status

- Confirmed product defects: none.
- Backend baseline: passing.
- Worker baseline: passing through both `pytest tests/` and `python -m pytest tests/`; `worker/pytest.ini` addresses the import-path issue found in the initial run.
- Frontend tests cover auth/billing/admin views, formatters, waveform peak utilities, audio components, Goniometer behavior, A/B playback switching and startup errors, composable cleanup, and workbench actions/polling authorization/retry thresholds. These are mounted-component tests with mocks; a real-browser E2E suite is not configured or executed.
