# Backend full-run coverage history

This index preserves results captured from completed full backend coverage runs. API-COV-030 is the latest complete result. The earlier 2026-11-28 infrastructure attempt is retained separately in [backend-coverage-infrastructure-attempt-20261128.log](backend-coverage-infrastructure-attempt-20261128.log). The older `backend-coverage.log` contains the 220-test run, not the later runs below.

| Run | Completed (Asia/Makassar) | Tests | Line | Branch | Function | Result |
|---|---|---:|---:|---:|---:|---|
| API-COV-004 | 2026-11-27 22:47:50 | 273 | 94.05% | 81.93% | 91.96% | Passed |
| API-COV-005 | 2026-11-27 22:53:48 | 277 | 94.91% | 82.84% | 92.86% | Passed |
| API-COV-006 | 2026-11-27 22:58:08 | 283 | 95.74% | 84.10% | 92.86% | Passed |
| API-COV-007 | 2026-11-27 23:04:46 | 284 | 95.98% | 84.21% | 92.86% | Passed |
| API-COV-008 | 2026-11-27 23:13:57 | 288 | 96.12% | 84.66% | 92.86% | Passed; [detailed latest-run summary](backend-coverage-API-COV-008-summary.md) |
| API-COV-009 | 2026-11-28 01:56:53 | 295 | 96.77% | 85.53% | 92.86% | Passed across 75 suites; [raw full-run log](backend-coverage-20261128-rerun.log) |
| API-COV-010 | 2026-11-28 02:06:59 | 295 | 96.79% | 85.63% | 92.86% | Passed across 75 suites; includes duplicate stem-selection regression assertion; [raw full-run log](backend-coverage-20261128-workbench-rerun.log) |
| API-COV-011 | 2026-11-28 02:24:12 | 299 | 97.17% | 88.79% | 93.30% | Passed across 76 suites; includes PDF report white-box cases; [raw full-run log](backend-coverage-20261128-pdf-report-rerun.log) |
| API-COV-012 | 2026-11-28 04:26:46 | 300 | 97.31% | 89.08% | 93.30% | Passed across 76 suites; includes workbench split/handoff guard cases; [raw full-run log](backend-coverage-20261128-workbench-guards-rerun.log) |
| API-COV-013 | 2026-11-28 05:12:41 | 301 | 97.37% | 89.16% | 93.30% | Passed across 76 suites; covers contained splitter refund failure; [raw full-run log](backend-coverage-20261128-workbench-refund-failure-rerun.log) |
| API-COV-014 | 2026-11-28 05:19:50 | 302 | 97.62% | 89.68% | 93.30% | Passed across 76 suites; covers split/download/handoff rejection guards; [raw full-run log](backend-coverage-20261128-workbench-handoff-rerun.log) |
| API-COV-015 | 2026-11-28 05:26:29 | 302 | 97.69% | 89.83% | 93.30% | Passed across 76 suites; malformed region JSON and invalid-array rejection; [raw full-run log](backend-coverage-20261128-workbench-region-guards-rerun.log) |
| API-COV-016 | 2026-11-28 11:19:25 | 303 | 97.76% | 89.85% | 93.75% | Passed across 76 suites; Python spawn error propagation and splitter refund; [raw full-run log](backend-coverage-20261128-workbench-spawn-failure-rerun.log) |
| API-COV-017 | 2026-11-28 11:28:03 | 304 | 97.85% | 89.97% | 93.75% | Passed across 76 suites; missing S3 object and malformed worker JSON error/refund paths; [raw full-run log](backend-coverage-20261128-workbench-storage-json-rerun.log) |
| API-COV-018 | 2026-11-28 11:34:40 | 305 | 97.91% | 90.05% | 93.75% | Passed across 76 suites; separation debit failure removes queued Redis job; [raw full-run log](backend-coverage-20261128-workbench-debit-cleanup-rerun.log) |
| API-COV-019 | 2026-11-28 11:41:58 | 306 | 97.94% | 90.12% | 93.75% | Passed across 77 suites; Workbench Redis-unavailable guard returns 503 and Redis client recovers; [raw full-run log](backend-coverage-20261128-workbench-redis-unavailable-rerun.log) |
| API-COV-020 | 2026-11-28 11:50:41 | 307 | 98.02% | 90.26% | 93.75% | Passed across 77 suites; zero-duration audio rejection and non-404 S3 download failure propagation; [raw full-run log](backend-coverage-20261128-workbench-storage-duration.log) |
| API-COV-023 | 2026-11-28 13:50 | 310 | 98.23% | 90.37% | 94.20% | Passed across 78 suites; service-level tests cover both reported-size and buffer-length upload limits; [raw full-run log](backend-coverage-20261128-workbench-size-guard-rerun.log) |
| API-COV-024 | 2026-11-28 13:54 | 311 | 98.23% | 90.36% | 94.20% | Passed across 78 suites; valid 128 kbps MP3 input is clamped to the supported 192 kbps minimum; [raw full-run log](backend-coverage-20261128-workbench-mp3-floor-rerun.log) |
| API-COV-025 | 2026-11-28 14:04 | 311 | 98.23% | 90.44% | 94.20% | Passed across 78 suites; verifies MP3 192 kbps auto-export floor and WAV fallback for unsupported source metadata; WorkbenchService branches 81.10%; [raw full-run log](backend-coverage-20261128-workbench-export-fallback-rerun.log) |
| API-COV-026 | 2026-11-28 14:12 | 312 | 98.23% | 90.44% | 94.20% | Passed across 78 suites; verifies recognized worker validation errors map to HTTP 400 with splitter refund; WorkbenchService 100.00% lines / 81.10% branches / 92.19% functions; [raw full-run log](backend-coverage-20261128-workbench-worker-validation-rerun.log) |
| API-COV-027 | 2026-11-28 14:20 | 313 | 98.38% | 90.64% | 94.20% | Passed across 78 suites; malformed classification-worker JSON restores session status; sessionService.js 98.69% lines / 89.04% branches / 95.00% functions; [raw full-run log](backend-coverage-20261128-session-worker-malformed-json-rerun.log) |
| API-COV-028 | 2026-11-28 14:23 | 314 | 98.45% | 90.72% | 94.20% | Passed across 78 suites; ZIP expansion rejects 51 audio tracks before database writes; sessionService.js 98.98% lines / 89.46% branches / 95.00% functions; [raw full-run log](backend-coverage-20261128-session-upload-zip-limit-rerun.log) |
| API-COV-029 | 2026-11-28 14:31 | 315 | 98.52% | 90.79% | 94.20% | Passed across 78 suites; WAV metadata without duration rejects before persistence; sessionService.js 99.27% lines / 89.80% branches / 95.00% functions; [raw full-run log](backend-coverage-20261128-session-upload-invalid-metadata-rerun.log) |
| API-COV-030 | 2026-11-28 15:01 | 317 | 98.70% | 90.95% | 95.09% | Passed across 78 suites; diagnostic worker failure restores READY; compatibility wrappers delegate correctly; sessionService.js 100.00% lines / 90.57% branches / 100.00% functions; [raw log](backend-coverage-20261128-session-diagnostic-recovery-wrappers-rerun.log) |
| API-COV-022 | 2026-11-28 12:04 | 309 | 98.20% | 90.30% | 94.20% | Passed across 77 suites; adds short-timeout worker kill and splitter refund regression; [raw full-run log](backend-coverage-20261128-workbench-timeout-rerun.log) |
| API-COV-021 | 2026-11-28 11:57 | 308 | 98.12% | 90.35% | 93.75% | Passed across 77 suites; adds real MP3 source detection at 192 kbps; [raw full-run log](backend-coverage-20261128-workbench-mp3-rerun.log) |

An earlier 2026-11-28 full-suite attempt did not produce a valid result because PostgreSQL at `localhost:5434` was unreachable and the Docker daemon was stopped. It is recorded as API-ENV-002, not as a product test failure; services were subsequently restarted and API-COV-009 through API-COV-030 passed.
