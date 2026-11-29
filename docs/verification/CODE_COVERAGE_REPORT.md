# Code Coverage Report

**Run date:** 2026-11-29 (Asia/Makassar)
**Coverage run status:** Backend, worker, and frontend source coverage was refreshed post-merge. Counts below are executable source coverage, not test pass rates.

## Results

| Source area | Included source | Test result | Line/statement coverage | Branch coverage | Function coverage |
|---|---|---:|---:|---:|---:|
| Backend | `backend/src/**/*.js` | 346 passed | **96.65% lines** | **89.35%** | **94.34%** |
| Worker | `worker/src/**/*.py` | 189 passed | **96.35% statements** | **96.31%** | Not reported separately by this report |
| Frontend | `frontend/src/**/*.{js,vue}` | 74 cases passed | **31.99% lines** (1,540/4,813), **30.83% statements** (1,609/5,218) | **19.97%** | **19.73%** |

Coverage.py reports a combined statement-and-branch total of 96.34% for the worker; the separate statement and branch percentages are shown above. Do not compare that combined figure directly with Node/Vitest line coverage.

The current full cross-runtime suites passed **609/609 cases**: backend 346, worker 189, frontend 74. The white-box catalog reconciles to **72/72 Passed** for its documented scopes. These are execution totals, separate from code coverage percentages.

The reports intentionally keep languages separate. Their tools define executable lines, statements, and branches differently, so no single cross-language percentage is published. Averaging the three percentages would be misleading. If one aggregate is later required, define a common line-counting method and combine covered executable lines over total executable lines, rather than averaging percentages.

The latest backend aggregate is API-COV-034, a completed 346-test run across 83 suites after merging email verification, Resend delivery, and OAuth identity foundation. Aggregate backend coverage is 96.65% lines / 89.35% branches / 94.34% functions (`verifiedUserService.js`, `auth.js`, and `jwt.js` at 100% / 100% / 100%; `authController.js` at 96.95% lines / 94.15% branches / 100.00% functions; `passwordResetService.js` at 100.00% lines / 96.30% branches / 100.00% functions; `emailDeliveryService.js` at 89.55% lines / 63.46% branches / 86.67% functions; `emailVerificationService.js` at 65.07% lines / 60.00% branches / 86.67% functions where Redis production branches are bypassed in `NODE_ENV=test`; `sessionService.js` at 100.00% lines / 91.50% branches / 100.00% functions).

## How the runs were collected

- Backend: Node's native test-runner coverage with `--test-coverage-include='src/**/*.js'`, which includes every backend source module, including modules not imported by a test. Run command: `POLARIS_FAST_STEM_MODE=1 npm run test:coverage` from `backend/`, against the user's running PostgreSQL, Redis, and MinIO services. API-COV-034 passed 346 tests across 83 suites. Node documents this coverage flag as experimental.
- The latest full run measures `auth.js`, `jwt.js`, `verifiedUserService.js`, `loginRateLimiter.js`, `tokenRevocationService.js`, `walletController.js`, `adminTransactionController.js`, and `adminUserController.js` at 100% lines / branches / functions; `authController.js` at 96.95% lines / 94.15% branches / 100.00% functions; `passwordResetService.js` at 100.00% lines / 96.30% branches / 100.00% functions; `paymentController.js` at 100% / 97.92% / 100%; `walletService.js` at 100% lines / 96.55% branches / 100% functions; `sessionController.js` at 100% lines / 97.06% branches / 100% functions; `sessionService.js` at 100.00% lines / 91.50% branches / 100% functions; `workbenchService.js` at 100.00% lines / 81.10% branches / 92.19% functions; and `pdfReportBuilder.js` at 100% lines / 94.17% branches / 100% functions. See the raw full-run evidence for all current per-file figures.
- Worker: `pytest-cov` 7.1.0 and coverage.py 7.17.5 with `--cov=src --cov-branch`. Run command: `python3 -m pytest --cov=src --cov-branch --cov-report=term-missing --cov-report=html:../docs/verification/evidence/worker-coverage-html --cov-report=json:../docs/verification/evidence/worker-coverage.json tests/` from `worker/`, yielding WKR-COV-014 (189 passed with one existing mel-filter warning).
- Frontend: Vitest with the V8 provider; `coverage.include` is set to `src/**/*.{js,vue}` so unimported files count as uncovered. Run command: `npm run test:coverage` from `frontend/`. FE-COV-013 passed 74 cases across 10 files, covering formatting, auth/workbench stores, check-inbox registration + `/verify-email` + reset-link modal + OAuth `hasPassword` guard, billing/admin views, A/B playback and startup-error behavior, polling authorization/retry thresholds, waveform utilities, and focused audio UI components.

## Evidence

- Latest full backend run (API-COV-034): [2026-11-29 post-verification log](evidence/backend-coverage-20261129-post-verification.log) and [latest copy](evidence/backend-coverage-latest.log). Prior baseline API-COV-033: [backend-final-coverage-post-wb-batch.log](evidence/backend-final-coverage-post-wb-batch.log); targeted backend regressions: [focused test batch](evidence/backend-targeted-wb-gap-tests.log); earlier baseline: [backend-coverage.log](evidence/backend-coverage.log).
- Worker raw output (WKR-COV-014): [worker-coverage.log](evidence/worker-coverage.log)
- Worker machine-readable totals: [worker-coverage.json](evidence/worker-coverage.json)
- Worker browsable report: [worker HTML coverage report](evidence/worker-coverage-html/index.html)
- Frontend latest raw output (FE-COV-013): [2026-11-29 post-verification log](evidence/frontend-coverage-20261129-post-verification.log). Prior baseline FE-COV-012: [frontend-final-coverage-post-wb-batch.log](evidence/frontend-final-coverage-post-wb-batch.log).
- Frontend browsable report: [frontend HTML coverage report](evidence/frontend-coverage-html/index.html)
- Isolated backend schema/storage setup: [migration output](evidence/backend-coverage-migrations.log), [bucket setup](evidence/backend-coverage-storage.log)

## Interpretation and gaps

- Backend's 96.65% line coverage leaves 10.65% of measured branches uncovered after adding `emailDeliveryService.js` and `emailVerificationService.js`. Redis live-cluster branches inside `emailVerificationService.js` (65.07% lines) are bypassed under `NODE_ENV=test` in favor of its deterministic memory fallback; live Redis single-claim verification behavior can be exercised via `NODE_ENV=development` or E2E capture runs. `verifiedUserService.js`, `jwt.js`, `auth.js`, `loginRateLimiter.js`, and `tokenRevocationService.js` remain at 100% lines/branches/functions.
- Worker coverage (WKR-COV-014) holds steady at 96.35% for statements (1,529/1,587) and 96.31% for branches (470/488), i.e., 96.34% combined statement-and-branch across 189 passing tests including `phase_analyzer.py` (100% statements and branches) after integrating the negative-lag fix.
- Frontend coverage snapshot FE-COV-013 rose to 31.99% lines, 30.83% statements, 19.97% branches, and 19.73% functions with the expanded `@vue/test-utils` suites covering `VerifyEmailView.vue` (100% lines/statements, 84.37% branches), `RegisterView.vue` (81.92% lines, 80.43% branches), `LoginView.vue` (80.35% lines, 90% branches), `ForgotPasswordModal.vue` (57.33% lines, 64.93% branches), and `AppNavbar.vue` (41.43% lines, 28.46% branches). E2E-01 through E2E-10 provide live Chromium evidence, with E2E-01 (4/4) and E2E-08 (7/7) re-verified against live `EMAIL_TRANSPORT=capture` email verification on 2026-11-29.
- Condition coverage is not reported by these configurations. Statement, branch, and line coverage do not prove requirement coverage or correctness of executed assertions.
- The frontend package install initially reported one high-severity advisory in transitive `follow-redirects@1.16.1`. The lockfile now resolves `1.16.3`; the post-update audit reports zero vulnerabilities, and the frontend coverage suite passes. See [dependency finding](DEFECT_REPORT.md#dependency-security-finding) and [audit JSON](evidence/frontend-audit.json).
