# Polaris Audio — Behavior Inventory

**Status:** Phase 2 source reconciliation with execution evidence added. “Confirmed” below means the behavior is supported by current implementation plus an independent current source such as tests, frontend usage, or a recent versioned design/commit. Related automated tests have passed, but this does not mean every behavior has been exhaustively verified.

**Current verification baseline:** 598/598 automated cases passed across backend (335), worker (189), and frontend (74). The white-box catalog is 72/72 Passed for its documented scopes. Latest coverage details are in [CODE_COVERAGE_REPORT.md](CODE_COVERAGE_REPORT.md); these totals do not claim complete requirement or code coverage.

## Evidence hierarchy used

1. Explicit project-owner decisions recorded in the confirmed-behavior inventory; the reset-token lifetime was set to 60 minutes on 2026-11-28.
2. Recent versioned design documents and recent commit intent.
3. Current API route, controller, service, worker, and frontend call sites.
4. Existing automated tests after inspection of their scope and assumptions.
5. Historical SRS, SDD, README, and black-box matrix.

Older documents are useful context. Their `PASSED` labels and test totals are not execution evidence for the current revision.

## Confirmed intended behavior

| ID | Behavior to preserve and verify | Evidence | Verification state |
|---|---|---|---|
| INT-AUTH-01 | Registration creates an audio-engineer account, wallet, welcome-ledger entry, and a JWT; the initial balance is 5 tokens. | `authController.js`, Prisma schema, auth tests, historical SRS/black-box matrix | Related backend tests passed; broader traceability pending |
| INT-AUTH-02 | Login applies a five-attempt, fifteen-minute lockout policy; password changes/recovery revoke prior sessions. | Login limiter, token-revocation service, lifecycle/auth tests, SRS UC-02/UC-03 | Backend tests pass; E2E-08 verified wrong-current-password rejection, correct password change, old bearer-token revocation, old-password denial, new-password login, and Redis cleanup. Email-based reset remains unverified |
| INT-AUTH-03 | A guest session is represented by the shared guest account and starts with 3 tokens; guests cannot perform daily claims. | Auth middleware/controller, dashboard/billing UI, auth/security tests | Related backend tests passed; broader traceability pending |
| INT-AUTH-04 | Password-reset tokens have a 60-minute lifetime, are stored by SHA-256 hash, can be claimed by at most one concurrent request, and use the in-memory fallback only for tokens created without Redis persistence. The service accepts a token through its recorded `expiresAt` timestamp and rejects it afterward. | Explicit project-owner decision on lifetime (2026-11-28); `passwordResetService.js`; memory/Redis expiry, replay, concurrency, malformed-data, and fallback tests | API-COV-033 passed 335/335; `passwordResetService.js` is 100% lines / 96.15% branches / 100% functions. A Redis live integration confirms one winner across concurrent processes. One uncovered branch is the defensive default for a missing `user.email`; persisted `User.email` is required by the schema. |
| INT-AUTH-05 | Production must use a unique configured JWT secret. The known local development fallback is permitted only outside production; missing or default production secrets prevent startup and token authentication/signing. | `backend/src/config/jwt.js`, backend startup, auth controllers/middleware, production configuration regression tests | API-COV-031 passed; `jwt.js` and `auth.js` are 100% lines / branches / functions. |
| INT-ACCESS-01 | Audio engineers own their sessions and workbench objects; cross-user access is denied. Admins are read-only for selected session views and cannot create or process audio jobs. | Authorization middleware, session/workbench services, IDOR and admin-segregation tests | Related backend tests passed; browser authorization flows not run |
| INT-WALLET-01 | Wallet mutations create ledger records and occur inside Prisma transactions. Daily claim grants 2 tokens; a claim is blocked while a prior claim is less than 24 hours old, and allowed at the exact 24-hour boundary. | Wallet service/controller; transaction tests; controlled-clock boundary regression; live E2E-09 | E2E-09 verified first claim UI feedback, +2 balance/ledger update, visible incoming-credit entry, same-day retry denial without duplicate credit, and cleanup. API-COV-033 rollback/concurrency and controlled-clock 23h59m rejection/exact 24h allowance are covered separately |
| INT-WALLET-02 | Current configured prices are 5 tokens for session repair, 5 for stem separation, 3 for asset splitting, and 2 for a PDF report. | `backend/src/config/pricing.js`, current frontend/backend use, commits `1ad4a19` and `bacb9b5` | Related backend tests passed; additional report repeat-charge behavior remains ambiguous |
| INT-PAY-01 | Payment orders use Midtrans checkout; a valid, idempotent payment notification credits the user wallet and creates a top-up record. | Payment controller, Midtrans config, wallet/security tests; live E2E-10 | E2E-10 verified UI creation and database persistence of a PENDING order, sandbox redirect URL, unchanged wallet, no related ledger entry, and cleanup. The app returned a demo Snap-token fallback; successful gateway token issuance, settlement, and real webhook integration remain unverified |
| INT-SESSION-01 | A session supports direct multi-file/ZIP ingestion, alignment verification, classification/pair management, diagnostics, auto/custom repair, audition sources, repaired ZIP download, and PDF report download. If direct upload fails after session creation, cleanup best-effort deletes uploaded S3 objects and the incomplete Session (cascading tracks), while preserving the original failure if cleanup also fails. | Session routes/controllers/services; direct-upload cleanup regression; API tests | API-COV-033 passed; storage failure triggers S3/DB cleanup, and cleanup failures are contained. Browser journey not run |
| INT-DSP-02 | Official sub-rumble detection and Butterworth high-pass cutoff is 35 Hz. | Project-owner decision (2026-11-28); `AGENTS.md`; `worker/src/dsp/signal_metrics.py`; `worker/src/dsp/repair_engine.py`; existing worker tests | Confirmed standard; existing worker evidence covers relevant behavior; no worker source changed in this batch |
| INT-DSP-01 | The worker provides deterministic functions for phase/signal metrics, health scoring, repair, classification, pairing, and audio workbench processing. | Worker modules and 189 collected worker test cases | Current worker suite passed; numerical acceptance criteria remain unresolved |
| INT-WB-01 | The workbench accepts WAV/FLAC/MP3 audio up to 100 MB, separates it into vocals/drums/bass/other, and reports asynchronous job states through polling. | Workbench routes/service, worker separator, `AssetSplitter`/`StemSeparator` UI, current black-box matrix | Live E2E-04 passed authenticated WAV submission, asynchronous polling, real `htdemucs` four-stem output, and expected 5-token charge; negative format/size cases remain separate |
| INT-WB-02 | Asset splitting accepts one to 100 regions, applies micro-fades, stores PCM-24 WAV assets, supports per-asset and ZIP export, and binds split/job records to their owner. | Current asset-splitter design, routes/service, worker split code, API/worker tests | E2E-05 harness evidence confirms browser split, wallet debit, ownership denial, cleanup, and MP3/FLAC ZIP export; broader invalid-region cases remain covered by backend/worker tests ([run](evidence/e2e-harness-e2e-05-live-20261128.md)) |
| INT-WB-03 | Only the four aligned stem-separation outputs may be sent to the Studio Workspace; asset-splitter outputs are standalone exports. | Current asset-splitter design, `send-to-session` API, frontend flow | E2E-04 verified four aligned Demucs outputs create a READY session with four tracks; live invalid-name rejection returned 400, and the API-COV-033 backend test exercises duration-mismatch rejection |
| INT-ADMIN-01 | Admins may list and inspect users/transactions, suspend/reactivate users, adjust tokens with a reason, and revoke sessions. Role changes are rejected under the single-admin policy. | Admin routes/controllers, admin test suites, recent admin design documents | E2E-06 live browser checks user management and role boundary; E2E-07 live browser checks transaction search/filter, empty/reset state, and user-detail navigation; backend cases cover API behavior. Broader admin edge cases remain |

## Confirmed defects

One DSP negative-lag delay-estimation defect was reproduced and fixed; see [DSP-001](DEFECT_REPORT.md#confirmed-product-defects). Source inspection and the passing suites cannot prove the application defect-free.

This is not a claim that the application has no defects. Add a product defect only after preserving reproducible evidence, identifying the path involved, and determining a cause.

## Ambiguous behavior requiring a decision or targeted verification

| ID | Ambiguity | Evidence and impact |
|---|---|---|
| AMB-API-01 | Error-status contract consistency | Several existing tests deliberately accept `400/500` for the same invalid-resource scenario. Clients cannot safely rely on a single response contract until endpoint-by-endpoint status semantics are defined. |
| AMB-DSP-01 | Numerical acceptance criteria for DSP and AI | The legacy SRS claims AI accuracy of at least 80% and specific audio quality outcomes, but no managed reference corpus, measurement procedure, tolerance, or coverage evidence was found. |
| AMB-PAY-01 | Payment/webhook test boundary | Local test flows simulate Midtrans notifications; requirements for a sandbox or production gateway verification, retries, and signature failure handling need explicit scope. |
| AMB-AUD-01 | Browser-level audio guarantees | Component tests and the reusable E2E-03 live run cover selected playback/A-B behavior, but sample-accurate playback, sub-50 ms switching, and cross-browser/device compatibility do not have repeatable thresholds or broad browser automation. |
| AMB-RESET-01 | Password-reset delivery and account-existence response | Current flow returns a reset token to the client for use in the UI and returns different response text for known and unknown accounts. The SRS describes emailing the link and explicitly says to report an unknown address. The owner selected a 60-minute lifetime, superseding the historical 30-minute text. Decide whether reset links should be emailed or exposed to the client and whether the response should conceal account existence; this decision is needed to finalize the WB-AUTH-07 expected result. |
| AMB-REPORT-01 | PDF charging and repeat-download behavior | The configured report cost is clear, but the desired charging/idempotency behavior for repeated report downloads needs explicit acceptance criteria. |

## Legacy behavior requiring a project-owner decision

| ID | Historical claim | Current evidence | Decision needed |
|---|---|---|---|
| LEG-UPLOAD-01 | Session ingestion supports ZIP/RAR and total session uploads up to 2 GB. | Current routes accept direct multipart files or ZIP; the route limit is 500 MB per file and no RAR handler was located. | Define supported archive types and total/per-file limits. |
| LEG-RETENTION-01 | Original/repaired audio is automatically removed after 24–48 hours. | `retentionExpiresAt` exists in the schema, but no cleanup scheduler or deletion workflow was found in the inspected source. | Confirm whether retention is required and define the enforcement service and evidence. |
| LEG-URL-01 | All download URLs expire within 60 minutes. | Session presigned URLs use 3,600 seconds; workbench URLs use 7,200 seconds. | Define one TTL policy or explicitly permit different policies. |
| LEG-DSP-01 | Historical guidance specified a 25 Hz sub-rumble high-pass cutoff. | Superseded by the project-owner decision confirming 35 Hz, matching the current detection and repair implementations. `AGENTS.md` now records 35 Hz as the official policy. | No decision remains open; retain the 25 Hz statement only as historical context. WB-DSP-02 is Passed against existing worker test evidence; no worker code change or rerun was needed. |
| LEG-PRICE-01 | Repair cost is a variable one/two-token estimate and the workbench is free. | Current flat-pricing configuration and recent commits charge the workbench and repair. | Mark historical pricing as superseded or restore it intentionally. |
| LEG-AUTH-01 | Google OAuth and emailed password-reset links are available. | No OAuth routes/provider or SMTP integration was found; reset is local-token based. | Explicitly defer, remove, or implement these flows. |
| LEG-REALTIME-01 | Processing progress is delivered through browser WebSocket and notifications through SMTP. | Server creates Socket.IO, but no frontend client consumer was found; the workbench polls every 1.5 seconds and no SMTP integration was found. | Define supported notification/progress channels. |
| LEG-TEST-01 | `docs/BLACKBOX_TESTING.md` reports 112 automated tests as passed. | This mission executed the current 220 backend, 189 worker, and 70 frontend cases; see the dated [test execution report](TEST_EXECUTION_REPORT.md). The historical 112-test total refers to an older revision and suite scope. | Preserve the old report as historical; use dated execution records for the current revision. |

## Technical implementation details, not requirements

- Redis/in-memory fallbacks are used for login limits and token revocation; their durability and multi-instance behavior are implementation concerns until a scalability requirement exists.
- The backend image hosts the Python execution environment. Docker Compose does not declare a separate worker container.
- Workbench manifests are stored in Redis and current splitter design proposes a 24-hour TTL; lifecycle guarantees still require testing.
- Audio objects are handled through S3-compatible storage and presigned URLs rather than Express streaming buffers.
- Tests use real Prisma access and selective mocks. Their presence does not prove full external-integration coverage.

## Behavior authority for the next phase

The `INT-*` entries are the initial test-design candidates. `AMB-*` entries require focused investigation or a documented owner decision. `LEG-*` entries must not be asserted as current expected behavior until reconciled.
