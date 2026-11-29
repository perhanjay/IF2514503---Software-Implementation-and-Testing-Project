# Quality and Residual Risk Assessment

**Assessment date:** 2026-11-28
**Assessment status:** Evidence-backed baseline; not a claim of complete verification or defect-free behavior.

## Evidence summary

- Backend API/integration suite (API-COV-033): 335/335 passed across 79 suites against running PostgreSQL, Redis, and MinIO services, with 98.77% lines / 91.70% branches / 95.56% functions. It includes auth/reset anti-replay, wallet rollback/concurrency and exact claim boundary, upload cleanup, signer denial, downstream repair refund, lifecycle, workbench validation/refund/storage/timeout, and PDF report cases.
- Worker suite: 189/189 passed; one non-failing mel-filter warning. Both `pytest tests/` and `python -m pytest tests/` pass after adding `worker/pytest.ini`.
- Frontend Vitest suite: all 74 cases pass across 10 files, covering formatters, auth/workbench-store state and actions, login/register/billing/admin views, waveform utilities, composable A/B playback/error/cleanup, polling, and focused audio components; coverage instrumentation includes every JS/Vue file under `frontend/src`.
- All 13 reconciled `INT-*` behavior entries have at least one designed case.
- The latest complete backend run includes four SessionService lifecycle cases, three wallet rollback/concurrency integration cases, workbench handoff coverage, and four PDF report-builder cases. An earlier Docker-unavailable attempt was superseded after services restarted.
- A supplemental focused live PostgreSQL/MinIO integration passed after that full run: an injected second-object upload failure left no S3 object, Session, or cascading Track rows. This focused result is documented separately and is not added to the full-suite aggregate.
- One worker phase-delay defect was reproduced and fixed with a regression test. Passing suites do not establish defect absence; see [defect report](DEFECT_REPORT.md) and [execution evidence](TEST_EXECUTION_REPORT.md).
- White-box catalog reconciliation: **72/72 Passed, 0/72 Partially executed, 0 Designed, 0 Blocked**. Passed cases have scoped execution evidence; this is not a claim of complete requirements or branch coverage.
- WB-AUTH-07 is Passed for the tested local client-token/controller behavior and registration rollback linked from WB-AUTH-01. No email provider is configured, so email reset delivery remains unverified and is explicitly flagged as a residual gap.

The `335/335`, `189/189`, and `74/74` figures (598 total) are test-case execution results only. They are **not** percentages of code covered. Per-runtime coverage percentages and scope are in the [code coverage report](CODE_COVERAGE_REPORT.md).

## Coverage and limitations

| Dimension | Assessment |
|---|---|
| Existing automated cases | 598/598 passed: backend 335, worker 189, frontend 74 |
| White-box catalog status | 72 Passed; 0 Partially executed; 0 Designed; 0 Blocked |
| Planned case execution | Black-box catalog: 33/36 Passed for scoped behavior, 1 Partially executed, 2 Observation; catalog entries link to existing tests/E2E evidence but do not map one-to-one to repository test IDs. E2E-01 through E2E-10 passed for documented scopes; API-COV-033 also exercises duration-mismatch rejection for the Studio handoff |
| Backend coverage | 98.77% lines; 91.70% branches; 95.56% functions |
| Worker coverage | 96.35% statements; 96.31% branches |
| Frontend coverage | 21.54% lines; 21.06% statements; 15.76% branches; 16.07% functions |
| Condition coverage | Not reported by the configured tools |
| Critical user journeys | API/integration paths cover auth, wallet, ingestion, diagnostics, repair, workbench, and admin; live browser E2E-01 through E2E-10 passed for documented scopes, including real Demucs separation, positive Studio handoff, account/password management, daily wallet claim, and pending sandbox checkout |
| Web Audio and frontend state | Waveform utilities, composable cleanup, polling, and selected audio components have focused tests; broad browser coverage for playback and remaining view journeys is absent |
| Payment provider | Local checkout and webhook assertions passed; no successful real Midtrans sandbox payment was verified |
| DSP/AI quality | Deterministic unit/integration tests pass, but numerical acceptance thresholds and a reference corpus remain unresolved |
| Operational behavior | No deployment/retention/queue durability smoke evidence; historical retention and notification requirements remain ambiguous |

The 598/598 figure is the latest full-suite baseline and predates the small DashboardView integrity-verification control added during E2E-02. That control passed in the live browser journey; no full automated suite or coverage run followed it.

## Residual risk

The passing suites establish a useful regression baseline for the checked-in tests and configured local environment. They do not establish production compatibility, browser correctness, full third-party service behavior, numerical quality against a reference corpus, or absence of defects. Case promotion is limited to scoped behaviors supported by existing evidence; it does not waive the residuals below.

All 72 catalog entries are Passed for their documented scopes. Residual coverage includes `audio_exporter.py` OSError temp-file cleanup arcs (74→73, 77–78), `silence_trimmer.py` OSError temp-unlink cleanup arcs (90→89, 93–94), its defensive empty/rate check at line 321 (preceded by `_ensure_stereo_2d`), and post-rounding guard at line 352. Installed-package import fallbacks and additional defensive/unreachable branches are also outside the scoped cases. E2E-01 through E2E-10 passed as supplemental live-browser journeys for their documented scopes; E2E-04 includes preview/playback, ZIP contents, invalid-stem rejection, and valid Studio handoff, while API-COV-033 covers duration mismatch. E2E-06 verifies admin account controls and role boundaries; E2E-07 transaction audit search/filter/detail; E2E-08 profile/password update and session revocation; E2E-09 daily claim, ledger entry, duplicate denial, and cleanup; and E2E-10 pending checkout persistence, no-credit behavior, and cleanup. E2E-10 received the app's demo Snap-token fallback, so successful third-party payment-provider behavior remains unverified. Email reset delivery and operational/deployment behaviors also remain unverified and are not implied by the 72/72 white-box status. The FE-COV-012 percentage snapshot predates the small DashboardView verification-button change and does not include that added control.

The initial backend run with an incompatible MinIO bucket/URL was invalid and excluded from defect counts; the correctly configured isolated run passed. A test configuration issue found in the worker launcher was corrected and verified. Neither result is a confirmed product defect.

## Follow-up needed for release-level confidence

1. Configure/select an email provider before treating email reset-link delivery as verified; keep local client-token behavior and email delivery distinct.
2. Decide remaining `AMB-*` and `LEG-*` behaviors in [behavior inventory](VALIDATED_BEHAVIOR_INVENTORY.md), including report repeat charging, retention, and supported upload limits. The DSP cutoff policy is resolved at 35 Hz.
3. Preserve the explicit OS/defensive/import-fallback coverage residuals; no product behavior should be inferred from their exclusion.
4. Extend browser journeys to other high-risk UI and device/browser combinations; E2E-01 through E2E-10 now run through the reusable Chromium/CDP harness.
5. Validate Midtrans sandbox behavior and operational service recovery only in an explicitly controlled environment.
