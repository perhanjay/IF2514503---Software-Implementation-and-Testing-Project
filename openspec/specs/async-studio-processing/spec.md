# async-studio-processing Specification

## Purpose

Prevent reverse-proxy HTTP timeouts and improve Studio Workspace responsiveness by executing heavy Studio stages (`classify`, `diagnose`, `repair-auto`, `repair-custom`) asynchronously with Redis job state, polling fallback, and real-time Socket.IO progress updates.

## Requirements

### Requirement: Asynchronous HTTP 202 dispatch for heavy Studio processing stages
`POST /api/v1/sessions/:id/classify`, `pairs/ai`, `diagnose`, `repair-auto`, and `repair-custom` SHALL validate preconditions and deduct tokens upfront, set session status to `PROCESSING`, enqueue the background job in Redis, and return HTTP `202 Accepted` with `{ jobId, sessionId, stage, status, progress, stepMessage, session }` immediately.

#### Scenario: Studio classify, diagnose, and repair endpoints return 202 Accepted immediately
- **WHEN** an authenticated session owner triggers `POST /api/v1/sessions/:id/classify`, `diagnose`, `repair-auto`, or `repair-custom` on an eligible session
- **THEN** the API SHALL validate preconditions, transition session status to `PROCESSING`, enqueue the background job, and respond immediately with HTTP `202` and a `jobId`

#### Scenario: Concurrent processing trigger on a PROCESSING session is rejected with 409 Conflict
- **WHEN** a user triggers `classify`, `diagnose`, or `repair-*` while the session already has `status: "PROCESSING"`
- **THEN** the API SHALL reject the duplicate trigger with HTTP `409 Conflict` without deducting tokens or spawning a duplicate worker job

#### Scenario: Repair failure in background triggers atomic auto-refund and restores READY status
- **WHEN** an async `repair-auto` or `repair-custom` job fails during Python execution or S3 upload after tokens were deducted
- **THEN** the backend SHALL atomically credit a `REFUND` transaction once for that session/job, restore the session status to `READY` (or `REPAIRED` if previously repaired), record the error in Redis job status, and emit `session:failed`

### Requirement: Studio job status polling endpoint and authenticated Socket.IO progress stream
The backend SHALL expose `GET /api/v1/sessions/:id/job-status` (owner/admin-guarded, rate-limited with `statusPollingLimiter`) returning the latest Redis job progress (`{ jobId, sessionId, stage, status, progress, stepMessage, error, tokenRefunded, session }`), and Socket.IO SHALL join authenticated users to a private room (`user:<userId>`) on connection and emit `session:progress`, `session:completed`, and `session:failed` events strictly to the owning user's room.

#### Scenario: Real-time progress and completion reach only the owning user's Socket.IO room
- **WHEN** a Studio background job updates progress or completes/fails for User A
- **THEN** the server SHALL emit `session:progress` / `session:completed` / `session:failed` only to room `user:<userAId>`, and User B SHALL neither receive User A's events nor access `GET /api/v1/sessions/:id/job-status` (receiving `403`)

#### Scenario: Dashboard tracks Studio stage progress via Socket.IO with polling fallback
- **WHEN** a user clicks Classify, Diagnose, Auto-Fix, or Custom Repair in `DashboardView`
- **THEN** the UI SHALL display live step/percentage progress driven by Socket.IO events (with automatic polling fallback to `GET /api/v1/sessions/:id/job-status` if the socket is disconnected) and update the session in-place upon completion without full-page reload
