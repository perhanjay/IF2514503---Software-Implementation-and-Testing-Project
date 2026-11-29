# Code Coverage Report

**Run date:** 2026-11-28 (Asia/Makassar)
**Coverage run status:** Backend, worker, and frontend source coverage was collected. Counts below are executable source coverage, not test pass rates.

## Results

| Source area | Included source | Test result | Line/statement coverage | Branch coverage | Function coverage |
|---|---|---:|---:|---:|---:|
| Backend | `backend/src/**/*.js` | 335 passed | **98.77% lines** | **91.70%** | **95.56%** |
| Worker | `worker/src/**/*.py` | 189 passed | **96.35% statements** | **96.31%** | Not reported separately by this report |
| Frontend | `frontend/src/**/*.{js,vue}` | 74 cases passed | **21.54% lines** (1,013/4,702), **21.06% statements** (1,075/5,103) | **15.76%** | **16.07%** |

Coverage.py reports a combined statement-and-branch total of 96.34% for the worker; the separate statement and branch percentages are shown above. Do not compare that combined figure directly with Node/Vitest line coverage.

The current full cross-runtime suites passed **598/598 cases**: backend 335, worker 189, frontend 74. The white-box catalog reconciles to **72/72 Passed** for its documented scopes. These are execution totals, separate from code coverage percentages.

The reports intentionally keep languages separate. Their tools define executable lines, statements, and branches differently, so no single cross-language percentage is published. Averaging the three percentages would be misleading. If one aggregate is later required, define a common line-counting method and combine covered executable lines over total executable lines, rather than averaging percentages.

The latest backend aggregate is API-COV-033, a completed 335-test run across 79 suites. It adds best-effort direct-upload cleanup, a strict daily-claim cutoff, signer-denial, and downstream repair-failure regression cases to API-COV-032. Aggregate backend coverage is 98.77% lines / 91.70% branches / 95.56% functions; `auth.js` and `jwt.js` are each 100% lines / branches / functions; `authController.js` is 100% lines / 99.25% branches / 100% functions; `passwordResetService.js` is 100% lines / 96.15% branches / 100% functions; `sessionService.js` is 100.00% lines / 91.45% branches / 100.00% functions.

## How the runs were collected

- Backend: Node's native test-runner coverage with `--test-coverage-include='src/**/*.js'`, which includes every backend source module, including modules not imported by a test. Run command: `npm run test:coverage` from `backend/`, against the user's running PostgreSQL, Redis, and MinIO services. API-COV-033 passed 335 tests across 79 suites. Node documents this coverage flag as experimental.
- The latest full run measures `auth.js` and `jwt.js` at 100% lines / branches / functions, `authController.js` at 100% lines / 99.25% branches / 100% functions, `loginRateLimiter.js` and `tokenRevocationService.js` at 100% / 100% / 100%, `passwordResetService.js` at 100% statements / 96.15% branches / 100% functions, `walletController.js` at 100% / 100% / 100%, `paymentController.js` at 100% / 97.92% / 100%, `walletService.js` at 100% statements / 96.55% branches / 100% functions, `adminTransactionController.js` and `adminUserController.js` at 100% / 100% / 100%, and `sessionController.js` at 100% statements / 97.06% branches / 100% functions. `sessionService.js` is at 100.00% lines / 91.45% branches / 100% functions; `workbenchService.js` is at 100.00% lines / 81.10% branches / 92.19% functions; `pdfReportBuilder.js` is at 100% lines / 94.17% branches / 100% functions. See the raw full-run evidence for all current per-file figures.
- Worker: `pytest-cov` 7.1.0 and coverage.py 7.17.5 with `--cov=src --cov-branch`. Run command: `python -m pytest --cov=src --cov-branch --cov-report=term-missing --cov-report=html:... --cov-report=json:... tests/` from `worker/`, using the project dependencies. The 189 tests passed with one existing mel-filter warning.
- Frontend: Vitest with the V8 provider; `coverage.include` is set to `src/**/*.{js,vue}` so unimported files count as uncovered. Run command: `npm run test:coverage` from `frontend/`. FE-COV-012 passed 74 cases across 10 files, including formatting, auth/workbench stores, login/registration/billing/admin views, A/B playback and startup-error behavior, polling authorization/retry thresholds, waveform utilities, and focused audio UI components.

## Evidence

- Backend raw output and per-file line/branch/function table: [backend-coverage.log](evidence/backend-coverage.log)
- Latest full backend run (API-COV-033): [raw coverage log](evidence/backend-final-coverage-post-wb-batch.log); targeted backend regressions: [focused test batch](evidence/backend-targeted-wb-gap-tests.log). API-COV-032 is the superseded baseline at [raw log](evidence/backend-coverage-20261128-reset-token-concurrency-rerun.log). Earlier session upload and worker runs remain linked below in the execution report. The incomplete infrastructure attempt is [retained separately](evidence/backend-coverage-infrastructure-attempt-20261128.log).
- Worker raw output: [worker-coverage.log](evidence/worker-coverage.log)
- Focused repair-engine execution and coverage output: [worker-repair-engine-focused.log](evidence/worker-repair-engine-focused.log)
- Focused workbench and stem-separator execution and coverage output: [worker-stem-separator-focused.log](evidence/worker-stem-separator-focused.log)
- Focused phase-analyzer execution and coverage output: [worker-phase-analyzer-focused.log](evidence/worker-phase-analyzer-focused.log); failing reproduction before the fix: [worker-phase-analyzer-reproduction.log](evidence/worker-phase-analyzer-reproduction.log)
- Focused signal-metrics run: [worker-signal-metrics-focused-final.log](evidence/worker-signal-metrics-focused-final.log)
- Focused audio-exporter and silence-trimmer run: [worker-workbench-export-trim-focused.log](evidence/worker-workbench-export-trim-focused.log)
- Worker machine-readable totals: [worker-coverage.json](evidence/worker-coverage.json)
- Worker browsable report: [worker HTML coverage report](evidence/worker-coverage-html/index.html)
- Frontend latest raw output (FE-COV-012): [final coverage log](evidence/frontend-final-coverage-post-wb-batch.log); [targeted regression log](evidence/frontend-targeted-wb-gap-tests.log). Earlier frontend coverage output: [frontend-coverage.log](evidence/frontend-coverage.log)
- Frontend browsable report: [frontend HTML coverage report](evidence/frontend-coverage-html/index.html)
- Isolated backend schema/storage setup: [migration output](evidence/backend-coverage-migrations.log), [bucket setup](evidence/backend-coverage-storage.log)

## Interpretation and gaps

- Backend's latest 98.77% line coverage leaves 8.30% of measured branches uncovered. Login throttling, token revocation, JWT configuration, and authentication middleware have 100% branch coverage; password reset is 96.15% and PDF report generation 94.17%. `sessionService.js` is at 91.45% branch coverage; `workbenchService.js` is at 81.10% branch coverage with all executable lines covered. Direct service tests verify both oversized `file.size` and `buffer.length` guards that Multer normally intercepts at the API boundary. Real MP3 fixtures verify bitrate flooring through auto-export; unsupported metadata verifies WAV fallback. A simulated timeout verifies worker termination and refund behavior. Review remaining per-file paths before setting thresholds.
- Worker coverage is 96.35% for statements and 96.31% for branches (96.34% combined statement-and-branch). `mel_spectrogram.py` and `phase_analyzer.py` measure 100% statements and branches; `repair_engine.py` 100% / 98.28%; `stem_separator.py` 97.44% / 100%; `signal_metrics.py` 99.19% / 94.74%; `audio_exporter.py` 93.22% / 91.67%; and `silence_trimmer.py` 98.25% / 96.67%. The worker CLI and Hugging Face client error paths now have targeted tests; `worker.py` is at 93.22% statements / 94.59% branches and `huggingface_client.py` at 100% statements / 93.75% branches. The classifier white-box batch raised `instrument_classifier.py` to 82.17% statements / 98.08% branches. `mel_spectrogram.py` now measures 100% statements and branches. `pairing_detector.py` is now 100% statements / 87.50% branches (96.94% combined), and `health_score.py` is now 100% statements / branches. Remaining gaps include environment-dependent fallback imports and structural arcs in other modules.
- Frontend coverage snapshot FE-COV-012 is 21.54% lines, 21.06% statements, 15.76% branches, and 16.07% functions. AdminUsersView has 97.87% statements / 100% lines, 91.42% branches, and 100% functions; AdminTransactionsView has 97.70% statements, 100% lines/functions, and 92.42% branches. Both exceed 90% in each metric. BillingView remains at 91.26% statements / 81.94% branches. Other Vue views remain largely uncovered. E2E-01 through E2E-10 have supplemental live Chromium evidence; E2E-03 verified repair/audition/downloads, E2E-04 real Demucs separation/Studio handoff, E2E-05 asset splitting/exports, E2E-06 admin account controls, E2E-07 transaction audit filtering/detail, E2E-08 profile/password settings, E2E-09 wallet daily claim behavior, and E2E-10 pending sandbox checkout persistence/no-credit behavior using the app's demo token fallback. The reusable browser harness runs E2E-01–10. FE-COV-012 predates the DashboardView verification-button change and does not include that added control.
- Condition coverage is not reported by these configurations. Statement, branch, and line coverage do not prove requirement coverage or correctness of executed assertions.
- The frontend package install initially reported one high-severity advisory in transitive `follow-redirects@1.16.1`. The lockfile now resolves `1.16.3`; the post-update audit reports zero vulnerabilities, and the frontend coverage suite passes. See [dependency finding](DEFECT_REPORT.md#dependency-security-finding) and [audit JSON](evidence/frontend-audit.json).
