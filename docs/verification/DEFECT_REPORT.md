# Defect Report

**Assessment date:** 2026-11-28

## Confirmed product defects

| ID | Finding | Evidence | Classification | Disposition |
|---|---|---|---|---|
| DSP-001 | `detect_fake_stereo` mapped a peak index from the negative-lag slice as `min_lag + offset`, reporting 24 ms for the module demo's known 12 ms delayed channel. | Deterministic pre-fix failure: [reproduction log](evidence/worker-phase-analyzer-reproduction.log); regression and post-fix coverage: [focused log](evidence/worker-phase-analyzer-focused.log), [worker coverage log](evidence/worker-coverage.log). | Confirmed DSP delay-estimation defect | Fixed by mapping the negative-window offset from `-max_lag` back to positive delay magnitude; the known 12 ms regression passes and `phase_analyzer.py` has 100% statement/branch coverage. |
| SEC-AUTH-001 | Authentication used the known hard-coded development JWT secret whenever `JWT_SECRET` was missing, including in production. The same predictable value was supplied by the Compose and example environment defaults, allowing a party who knew the repository default to forge accepted JWTs if deployed with that configuration. | Production-key regression signs a token with the known default and verifies authentication rejects it before database lookup; startup regression verifies the backend exits before listening. [focused auth log](evidence/backend-auth-middleware-focused-20261128.log), [API-COV-031 full run](evidence/backend-coverage-20261128-auth-secret-hardening-rerun.log). | Confirmed authentication configuration vulnerability | Fixed by centralizing JWT resolution, rejecting missing or known development secrets in production, validating before server listen, and making Compose expose `NODE_ENV` and `JWT_SECRET` as configurable values without a secret default. Development/test fallback remains local-only. |
| SEC-AUTH-002 | Password-reset token consumption used a read-then-delete flow, while the controller updated the password before checking whether token consumption succeeded. Two concurrent reset requests could both verify one token, both update the account, and both return success. | Pre-fix reproduction consumed the same memory token twice concurrently: [reproduction log](evidence/backend-reset-consume-race-reproduction-20261128.log). Post-fix memory/controller regression and cross-process Redis `GETDEL` check pass: [focused log](evidence/backend-auth-controller-reset-concurrency-focused-20261128.log), [live Redis integration](evidence/backend-redis-auth-services-live-20261128.log), [API-COV-032 full run](evidence/backend-coverage-20261128-reset-token-concurrency-rerun.log). | Confirmed password-reset anti-replay security defect | Fixed with synchronous local claiming and atomic Redis `GETDEL`; the controller now claims and validates the token before updating the password. Redis-backed tokens fail closed if the atomic claim cannot be performed. If the database update then fails, the token is spent and the user must request another reset token. |

## Test infrastructure finding

| ID | Finding | Evidence | Classification | Disposition |
|---|---|---|---|---|
| ENV-001 | Initially, `pytest tests/` failed collection because `test_huggingface_client.py` could not import `src`. | Runs WKR-001 through WKR-003 in [test execution report](TEST_EXECUTION_REPORT.md) | Test-runner configuration defect; not a product defect | Resolved by adding `worker/pytest.ini` with `pythonpath = .`; the documented `pytest tests/` command then passed all 62 tests. |

## Dependency security finding

| ID | Finding | Evidence | Classification | Disposition |
|---|---|---|---|---|
| DEP-001 | npm audit identified high-severity advisory GHSA-mrwp-f3q8-3g9p in transitive `follow-redirects@1.16.1` under Axios. | Audit output and follow-up are recorded in [frontend-audit.json](evidence/frontend-audit.json). | Third-party dependency vulnerability | Updated the lockfile-resolved dependency to `follow-redirects@1.16.3` with `npm update follow-redirects`; frontend coverage tests passed afterward and the subsequent audit reported zero vulnerabilities. |

## Excluded invalid run

The first backend run used a disposable MinIO bucket name and public URL that did not match test assumptions (`polaris-audio-stems` and `localhost:9000`). It produced cascading storage failures and cancellations. After aligning the test-only bucket and URL settings, all 214 tests passed. The first run is retained in the execution report for auditability and is excluded from confirmed product defects.

## Open risk areas

- A Chromium/CDP browser harness now automates E2E-01 registration, E2E-02 studio preparation, E2E-03 repair/audition/downloads, E2E-04 real Demucs workbench separation, E2E-05 asset splitting/export, E2E-06 admin account management, E2E-07 transaction audit search/filter/detail, E2E-08 account profile/password security, E2E-09 daily wallet claims, and E2E-10 pending checkout order/no-credit behavior. E2E-10 received the application's demo token fallback; successful provider integration remains unverified. Browser playback/device compatibility and broader view journeys remain unverified; component tests use mocked audio APIs.
- DSP/AI numerical acceptance criteria lack a validated reference corpus and tolerances.
- DSP-001 is fixed and covered by one known-delay synthetic fixture; broader delay-estimation quality still needs a calibrated reference corpus.
- Payment tests assert local behavior but no successful real Midtrans sandbox payment was verified.
- Historical requirements for retention, OAuth/email reset, progress notifications, URL TTL consistency, and audio rumble threshold remain unresolved in the behavior inventory.
- Line/statement, branch, and function coverage is configured per runtime; condition coverage is not reported. See [code coverage report](CODE_COVERAGE_REPORT.md).
