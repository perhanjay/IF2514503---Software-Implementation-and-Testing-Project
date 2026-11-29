# Black-Box and White-Box Testing Report

**Assessment date:** 2026-11-28 (Asia/Makassar)
**Report status:** Executed suite results and white-box catalog statuses reconciled; genuine behavior, integration, and E2E gaps remain.

## Executive summary

The latest configured suites passed: backend **335/335** across 79 suites, worker **189/189**, and frontend **74/74** across 10 files (**598 total**). These are test execution counts, not coverage percentages. The backend suite primarily provides black-box API and integration evidence; worker tests primarily exercise internal DSP, AI, repair, workbench functions, and orchestration paths; frontend tests cover selected utility, store, auth/billing/admin-view, component, and composable behavior. The worker result reuses WKR-COV-013 because this batch did not change worker source or tests.

This full-suite baseline predates the small DashboardView integrity-verification control added during E2E-02; that control was exercised in the live browser journey, but no full suite or coverage rerun followed it.

The white-box catalog contains 72 reconciled entries: **72 Passed and 0 Partially executed**. The black-box catalog now contains 36 entries: **33 Passed for scoped behavior, 1 Partially executed, and 2 Observation**. These scoped statuses link existing API assertions and live-browser evidence; they do not claim that every requirement variant has been exercised. Reset email delivery, full manual audition/device behavior, repeat-PDF charging policy, defensive OS cleanup, import-layout fallbacks, successful payment-provider behavior, and deployment behavior remain explicit gaps. E2E-01 through E2E-10 passed as supplemental live-browser runs for their documented scopes. E2E-03 verified repair ledger integrity, A/B and mono controls, and ZIP/PDF responses; E2E-04 verified real Demucs separation, preview/playback, default WAV ZIP contents, invalid-stem rejection, and aligned Studio handoff; E2E-05 verified split persistence, token charging, cross-user denial, and MP3/FLAC ZIP contents; E2E-06 verified engineer denial, admin account actions, ledger changes, and session revocation; E2E-07 verified transaction search, type filtering, empty/reset state, and user-detail navigation; E2E-08 verified profile/password settings and session revocation; E2E-09 verified wallet claim and duplicate denial; E2E-10 verified pending checkout order persistence, no wallet credit, and cleanup. E2E-10 received the app's demo Snap-token fallback; it does not establish successful gateway integration or payment settlement. The reusable browser harness covers E2E-01 through E2E-10.

## Black-box testing conducted

### Scope and method

The backend suite used the Express API with Supertest and disposable PostgreSQL, Redis, and MinIO services. It exercised externally visible API responses and workflows, including persisted state where the tests assert it. The test files cover authentication, wallet and payment behavior, ingestion, diagnostics, repair, audition, IDOR/input validation, lifecycle behavior, admin operations, and workbench processing.

### Result

| Suite | Execution | Result | Evidence |
|---|---|---|---|
| Backend API/integration and white-box services | `npm run test:coverage` in `backend/` | **335 passed, 0 failed, 0 cancelled**, across 79 suites; includes auth/reset anti-replay, PostgreSQL wallet rollback/concurrency and exact claim boundary, direct-upload cleanup, denied signer suppression, repair failure refund, admin, payment, session, workbench, and PDF report cases | [API-COV-033 final log](evidence/backend-final-coverage-post-wb-batch.log) |
| Frontend selected behavior | `npm run test:coverage` in `frontend/` | **74 passed** across 10 Vitest files, including formatter, auth/workbench stores, login/register/billing/admin views, audio A/B/error/cleanup, polling authorization/retry, waveform utility, audio component, and Goniometer cases | [FE-COV-012 final log](evidence/frontend-final-coverage-post-wb-batch.log) |

Backend black-box coverage areas represented by the executed suite include authentication and authorization, wallet/payment paths, upload/session lifecycle, diagnostics and repair, reports/audition, admin APIs, and workbench endpoints. The catalog links each row to the most relevant existing test file and aggregate run evidence; those links do not equate one catalog case to one automated test or establish full requirement coverage.

The frontend cases exercise observable form submissions and routing, billing/admin view state, utility outputs, audio-node teardown at component unmount, and store polling outcomes. They are component-level tests with mocked services. Live Chromium runs passed E2E-01 through E2E-10 for their documented scopes, and all ten now run through the reusable harness. E2E-10 verified only pending-order behavior; the demo token fallback indicates a real provider token was not returned.

## White-box testing conducted

### Scope and method

The worker suite directly exercises internal functions and modules for AI classification/client behavior, DSP calculations, repair transforms, and workbench audio processing. Frontend tests also inspect composable/store state and lifecycle behavior. Coverage instrumentation was enabled to identify executed and unexecuted source paths.

### Result

| Source area | Executed tests | Line/statement coverage | Branch coverage | Function coverage |
|---|---:|---:|---:|---:|
| Backend `backend/src/**/*.js` | 335 | 98.77% lines | 91.70% | 95.56% |
| Worker `worker/src/**/*.py` | 189 | 96.35% statements | 96.31% | Not separately reported |
| Frontend `frontend/src/**/*.{js,vue}` | 74 | 21.54% lines; 21.06% statements | 15.76% | 16.07% |

Evidence and per-file reports are available in the [code coverage report](CODE_COVERAGE_REPORT.md), including backend and worker logs and browsable worker/frontend HTML reports.

## Failures, warnings, and defects

- The final configured suites passed. The worker suite emitted one non-failing warning that one mel filter had all-zero values for a fixture configuration.
- An initial backend attempt used incompatible disposable MinIO bucket/URL settings and failed/cancelled tests. It was treated as an invalid test-environment run, not as a product defect. The correctly configured isolated backend run then passed 214/214.
- One phase-delay defect was reproduced, corrected, and regression-tested. Other defects may remain; passing suites do not establish defect absence.
- New backend white-box tests raised branch coverage in `loginRateLimiter.js` to 62.50%, `passwordResetService.js` to 61.29%, and `tokenRevocationService.js` to 62.96%; they also verify fifth-attempt lockout, expiry, reset-token replay prevention, and token timestamp boundaries.
- A prior frontend dependency audit found a high-severity transitive `follow-redirects` advisory. The lockfile was updated to `1.16.3`; the subsequent audit reported zero vulnerabilities. See [defect report](DEFECT_REPORT.md) and [audit evidence](evidence/frontend-audit.json).

## Coverage and interpretation limits

- There is no defensible single percentage for the whole multilingual codebase using the current tools; the metrics use different line/statement and branch definitions.
- The backend line percentage is high relative to its branch percentage, leaving conditional paths unexecuted. API-COV-033 reports 98.77% lines / 91.70% branches / 95.56% functions; SessionService measures 100.00% lines / 91.45% branches, WorkbenchService 100.00% lines / 81.10% branches, and PDF report generation 100% lines / 94.17% branches. Wallet rollback and concurrent-debit integration tests passed and are cross-linked in the corresponding catalog entries.
- Focused white-box coverage has improved: worker separator short-input/alignment/configuration/progress, health-score rules, signal-metric edge paths, and frontend waveform utility branches are now tested. Worker and frontend source still have substantial uncovered paths. E2E-01–10 have live-browser evidence, including E2E-03 repair/audition/downloads, E2E-04 real Demucs separation/preview/export/handoff, E2E-05 split/export/access control, E2E-06 admin actions/engineer denial, E2E-07 transaction audit search/filter/detail, E2E-08 profile/password/session security, E2E-09 daily wallet claim, and E2E-10 pending checkout/no-credit behavior; other Vue views/components remain unverified. The reusable browser harness covers E2E-01–10. E2E-10 used the application's demo token fallback, so successful payment-provider integration remains open.
- Condition coverage is not reported. Coverage does not demonstrate correctness of assertions or fulfillment of business requirements.
- The white-box catalog status is 72/72 Passed for its scoped objectives. OS-dependent cleanup, defensive/unreachable branches, and installed-package import fallbacks are explicitly excluded residuals; suite totals must not be substituted for requirement traceability.

## Supporting documents

- [Black-box designed test cases](BLACK_BOX_TEST_CASES.md)
- [White-box designed test cases](WHITE_BOX_TEST_CASES.md)
- [Test execution report](TEST_EXECUTION_REPORT.md)
- [Code coverage report](CODE_COVERAGE_REPORT.md)
- [Coverage matrix](COVERAGE_MATRIX.md)
- [Defect report](DEFECT_REPORT.md)
