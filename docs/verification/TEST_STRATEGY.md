# Polaris Audio Verification Strategy

## Objective

Establish reproducible evidence for the behavior inventory in [VALIDATED_BEHAVIOR_INVENTORY.md](VALIDATED_BEHAVIOR_INVENTORY.md), identify defects without redefining expected behavior, and maintain a regression record for each correction.

## Scope and test levels

| Level | Purpose | Current mechanism | Planned addition/gap |
|---|---|---|---|
| Unit | Deterministic functions, branches, numerical boundaries | Backend Node tests, worker `pytest`, frontend Vitest | Backend service units and frontend composable/component tests |
| Component | Vue state, accessibility, and Web Audio lifecycle | None | Browser/component harness required |
| API | Request validation, authorization, contracts, and state mutations | Node test runner + Supertest | Normalize contract assertions and isolated fixtures |
| Integration | API, Prisma, MinIO/S3, Redis, Python worker, and payment boundary | Existing backend tests | Record exact infrastructure and mock/live boundary |
| E2E | Critical browser journeys | Manual matrix only | Scripted browser runner required |
| Operational | Compose health, retention, queue durability, actual external services | None | Container smoke and controlled sandbox checks |

## Evidence protocol

Each executed test must retain its command, environment/fixture identifiers, timestamp, exit status, raw output location, result, and defect ID when applicable. A planned case has `Actual result: not executed` and is never counted as passed.

## Environment controls

- Run backend tests only against an explicitly identified test database and disposable MinIO/Redis data. Existing helpers delete test-domain and guest users, so no shared environment may be assumed safe.
- Run worker tests in an environment with dependencies installed; label cases that use `ffmpeg`, Demucs, S3, Redis, or Hugging Face mocks.
- Do not invoke real Midtrans payments or a production Hugging Face endpoint in regression runs. Verify signatures and request behavior through controlled fixtures.
- Use supplied synthetic stems only for deterministic signal cases. Record the fixture name and generated anomaly.
- Run tests serially until fixture isolation is demonstrated; the current backend script already uses `--test-concurrency=1`.

## Risk priorities

| Priority | Areas | Reason |
|---|---|---|
| P0 | Authentication, authorization/IDOR, wallet ledger, payment webhook, destructive audio/session operations | Privacy, account access, and token-balance integrity |
| P1 | Upload/repair pipeline, worker failures/refunds, workbench ownership/export, reports | High-value user data and paid workflows |
| P2 | DSP edge cases, Web Audio auditioning, admin filters, responsive UI | Correctness and usability; browser/manual evidence needed |
| P3 | Visual styling and deferred legacy features | Must remain visible, but not a blocker for API safety |

## Entry and exit criteria

Test design begins only from `INT-*` behavior. `AMB-*` and `LEG-*` entries remain observation cases or blocked cases until their contract is decided.

Before a release-quality conclusion, all P0/P1 planned cases must have an executed result or an explicit blocker; every failure must have a defect record and regression outcome; coverage must be reported per configured runtime (condition coverage is currently unavailable); and browser E2E gaps must remain explicit.

## Regression policy

For a confirmed defect: preserve failing evidence, add the smallest test that reproduces it, make the minimal correction, rerun that test plus the affected suite, and record the before/after result. Tests are not weakened to match an implementation failure.
