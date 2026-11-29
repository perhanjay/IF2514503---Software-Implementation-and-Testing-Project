# Polaris Audio — System Understanding

**Status:** discovery draft. This document records observed implementation and does not establish product requirements or test results.

## Architecture and entry points

Polaris Audio is a web application with three primary code runtimes:

| Runtime | Entry points | Responsibilities observed in code |
|---|---|---|
| Browser | `frontend/src/main.js`, `frontend/src/router/index.js` | Vue user interface, Pinia state, HTTP requests, Web Audio playback, workbench polling |
| API | `backend/src/server.js`, `backend/src/app.js` | Express REST API, Socket.IO server, authentication, authorization, token transactions, storage coordination |
| Audio worker | `worker/src/worker.py` | AI classification, DSP analysis/repair, stem separation, silence splitting, transcoding, Redis/S3 communication |

Docker Compose provisions PostgreSQL 17, Redis 7, MinIO, the backend, and the Vite frontend. The backend image also installs Python, `ffmpeg`, audio libraries, and Demucs dependencies, so the worker functions are invoked from the backend deployment rather than defined as a separate Compose service.

## Modules and external dependencies

| Area | Main implementation | External dependency or boundary |
|---|---|---|
| Persistence | `backend/prisma/schema.prisma` | PostgreSQL via Prisma |
| Object storage | `backend/src/config/s3.js` | MinIO / S3-compatible API and presigned URLs |
| Queue-like state and rate limiting | Redis configuration plus workbench/session services | Redis 7; in-memory fallbacks exist for login limiting and token revocation |
| Payments | `paymentController.js`, `config/midtrans.js` | Midtrans Snap checkout and notification webhook |
| Authentication | `authController.js`, `middlewares/auth.js` | bcrypt and JWT |
| Audio utilities | `worker/src/dsp`, `worker/src/ai`, `worker/src/workbench` | NumPy, SciPy, SoundFile, Torch/Torchaudio, Demucs, Transformers, optional Hugging Face HTTP API, local `ffmpeg` |
| Real-time server | `backend/src/server.js` | Socket.IO; no frontend Socket.IO consumer was found in the source scan |

## Domain model

The Prisma schema defines the following core relationships:

| Entity | Key relationships and purpose |
|---|---|
| `User` | Owns one `Wallet`, many `Session`, `TokenTransaction`, and `TokenOrder` records; roles are `AUDIO_ENGINEER` or `ADMIN`; user status is `ACTIVE` or `SUSPENDED`. |
| `Wallet` | One per user; balance is changed with associated ledger records. |
| `TokenTransaction` | Ledger record linked to a user and wallet. Types: welcome grant, top-up, deduction, refund. |
| `TokenOrder` | Payment order with package, token amount, price, Midtrans metadata, and lifecycle status. |
| `Session` | Audio workspace record owned by a user, with tracks, pairs, diagnostics, repair configuration, health score, and status. |
| `Track` | Original/repaired object keys, label/classification, waveform metadata, status, and optional diagnostic result. |
| `TrackPair` | Two tracks within a session, classified by pair type. |
| `DiagnosticResult` | One result per track, including phase/signal findings and recommendations. |
| `RepairConfig` | One repair configuration per session. |

Tracked migrations create the initial schema, payment orders, and user suspension fields. Migrations have not been executed as part of this verification work.

## API and authorization surface

The backend registers 55 explicit route declarations under `/api/v1`. Main groups are:

| Route group | Observed operations | Access control |
|---|---|---|
| `/auth` | registration, login, guest session, password reset, profile, password change, current user | Public for initial auth/reset paths; JWT for account changes and current-user lookup |
| `/wallet`, `/payments` | balance/ledger, daily claim, package listing, checkout, order status, Midtrans webhook | JWT for user operations; audio-engineer guard for charges and claims; webhook is public but signature verification is implemented in the payment controller |
| `/sessions` | upload, integrity check, classification/pairing, diagnostics, repair, audition sources, downloads, report | JWT for reads; audio-engineer guard for changes and processing; services perform ownership checks; admins have selected read-only access |
| `/workbench` | separation, status, split, downloads, export, send stems to a session | JWT plus audio-engineer guard; service ownership checks |
| `/admin/users`, `/admin/transactions` | user directory/detail, suspension, token adjustments, session revocation, token audit | JWT plus admin guard |

`authenticate` verifies a bearer JWT, loads the user and wallet, blocks suspended users, and checks token revocation. `requireAudioEngineer` blocks admins from customer audio and billing changes; `requireAdmin` blocks non-admin access to admin routes.

## Observed state models

Session status values are `CREATED`, `UPLOADING`, `PROCESSING`, `READY`, `REPAIRED`, `FAILED`, and `EXPIRED`. The session service uses `PROCESSING` as a concurrency guard during classification, diagnostics, and repair, returns to `READY` after analysis, and sets `REPAIRED` after a successful repair. Exact permitted transitions still need behavioral validation.

Workbench jobs use a Redis-backed record with `QUEUED`, `PROCESSING`, `COMPLETED`, and `FAILED` states. The frontend polls job status every 1.5 seconds.

## Critical user journeys to validate

1. Register or start a guest session, authenticate, and receive an initialized wallet.
2. Upload a multitrack session, verify alignment, classify tracks/pairs, finalize, diagnose, repair, audition, and download a repaired ZIP/report.
3. Claim tokens, purchase a package, process an authenticated payment notification, and verify ledger idempotency.
4. Upload audio to the workbench, separate stems, poll job completion, export/split stems, and send selected aligned stems to the studio workspace.
5. Administer users, suspend/reactivate accounts, adjust tokens, revoke sessions, and inspect token history.

## Existing test infrastructure

| Layer | Existing test inventory | Execution mechanism | Assessment at discovery |
|---|---:|---|---|
| Backend API/integration | 214 named `it`/`test` cases across 15 files | `cd backend && npm test` runs Node’s test runner serially with `NODE_ENV=test` | Uses Supertest with the actual Express app and Prisma. Test helpers create records in a configured database and delete test-domain/guest users. Some flows require storage, Python processing, and payment configuration, so isolation and environment assumptions must be verified during execution. |
| Worker unit/component | 189 collected cases across 17 files | `cd worker && pytest tests/` | Strong focus on deterministic DSP and audio utility functions. Hugging Face, Demucs, S3, and Redis paths are mocked in selected tests; selected export/decode paths need local `ffmpeg`. |
| Frontend unit and live browser | 74 Vitest cases across formatter, auth/workbench stores, login/register/billing/admin views, composables, waveform utility, and audio components; reusable Chromium/CDP harness covers E2E-01–10 | `npm test` and `npm run test:coverage` use Vitest; `npm run e2e:live -- E2E-01|E2E-02|E2E-03|E2E-04|E2E-05|E2E-06|E2E-07|E2E-08|E2E-09|E2E-10` runs live browser scenarios | Focused tests cover auth forms and billing/admin view behavior, auth persistence/refresh, workbench actions, admin formatting, waveform extraction/mixing, Web Audio node cleanup on unmount, polling, and selected components. E2E-10 covers pending checkout order/no-credit behavior and cleanup; the app demo token fallback means successful payment-provider behavior remains unverified. Other views, browser compatibility and device behavior remain uncovered. |

No coverage instrumentation or threshold is configured in the package manifests. No test command has been run during Phase 1.

## Sources inspected

- `backend/src/app.js`, `backend/src/server.js`, route/controller/service modules, configuration modules, Prisma schema and migrations.
- `worker/src/worker.py`, DSP, AI, and workbench modules.
- `frontend/src/router`, stores, API-call sites, audio composables, and views/components involved in main flows.
- `docker-compose.yml`, Dockerfiles, package manifests, requirements, and existing test sources.

## Discovery limits

- Source inspection cannot establish that an observed behavior is intended, complete, secure, or working in a deployed environment.
- API contracts are implemented across route/controller/service code; there is no OpenAPI document.
- The former SRS/SDD and backlog documents are treated as historical evidence pending reconciliation.
