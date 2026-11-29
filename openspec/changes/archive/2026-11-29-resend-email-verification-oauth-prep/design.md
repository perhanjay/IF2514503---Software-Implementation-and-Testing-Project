# Design

## Context

Polaris Audio currently enforces local email/password auth in `backend/src/controllers/authController.js` backed by `User` (`passwordHash` required, no `emailVerifiedAt`) in `backend/prisma/schema.prisma`. Password resets already use `PasswordResetService` (`backend/src/services/passwordResetService.js`), which hashes tokens with SHA-256, stores payloads in Redis with a 60-minute TTL, uses atomic `GETDEL` for anti-replay consumption, and maintains an in-memory fallback for isolated unit tests.

Two specific codebase constraints shaped this design (see `proposal.md` for motivation):
1. **Guest vs. Unverified Paradox:** `POST /api/v1/auth/guest-session` provisions a shared `guest@polaris.audio` account with 3 demo tokens (`DashboardView.vue` promotes upgrading to a permanent account). Granting unverified users `0` tokens while logged in would make registered users feel worse off than unlogged guests.
2. **Existing Test & E2E Coupling:** Existing backend tests (`01_auth.test.js`, `09_*`, `10_*`, `23_*`, `31_*`) and live browser harness (`E2E-01`–`E2E-10`) currently assume `POST /auth/register` returns a JWT + 5-token wallet immediately and `POST /auth/forgot-password` returns `resetToken` in JSON.

## Goals / Non-Goals

**Goals:**
- Deliver transactional emails (verification + password reset) through Resend via a swappable `EmailDeliveryService` with zero HTTP secret leakage (`resetToken` removed from `/forgot-password` response).
- Implement **Verify-Before-Login (Option 1)** so `User` and `Wallet (+5 WELCOME_GRANT)` are created atomically only after email verification, preserving the 3-token Guest demo cleanly.
- Prepare `schema.prisma`, transactional account creation, and null-password guards so Google OAuth (`auth/google`) can be added in the next change with zero database migrations or controller rewrites.
- Provide a clean, realistic test-only capture adapter on `EmailDeliveryService` so automated tests exercise real email-link workflows without hitting Resend.

**Non-Goals:**
- Implementing Google OAuth routes, Passport/OIDC token exchange, or OAuth UI buttons in this change.
- Implementing Cloudflare Turnstile bot widgets/verification in this change.
- Changing Midtrans, DSP/Worker, or Guest (`3`-token) pricing/quota rules.

## Decisions

### Decision 1: `EmailDeliveryService` with Adapter Pattern (`Resend` + Test Capture)
- **Choice:** Create `backend/src/services/emailDeliveryService.js` exporting `sendVerificationEmail` and `sendPasswordResetEmail` backed by a configurable transport: `Resend` SDK when `RESEND_API_KEY` is configured and capture mode is off; an in-memory `capturedEmails` store (plus helper `getLastCapturedEmail` / `clearCapturedEmails`) when `NODE_ENV === 'test'` or `EMAIL_TRANSPORT=capture`.
- **Rationale:** Removes raw `resetToken` from `POST /forgot-password` JSON responses (`AuthController.forgotPassword`) while keeping unit/API tests realistic (tests assert an email was dispatched to the user and extract the token from the captured email rather than an API leak).
- **Alternative Considered:** Keeping `resetToken` in HTTP JSON behind a `NODE_ENV === 'test'` flag. Rejected because it weakens the API contract under test and diverges from production behavior.

### Decision 2: Pending Signup in Redis + Atomic `GETDEL` Claim (Option 1)
- **Choice:** Introduce `EmailVerificationService` (mirroring `PasswordResetService` with `auth:verify:<sha256>` and `auth:verify-cooldown:<email>` keys in Redis + memory fallback).
  - `POST /api/v1/auth/register` validates inputs, checks `prisma.user.findUnique({ where: { email } })` for `409`, hashes password with `bcrypt`, stores `{ name, email, passwordHash, expiresAt }` (60-min TTL), records a 60-second resend cooldown, dispatches `/verify-email?token=<raw>` via `EmailDeliveryService`, and returns `202 Accepted { requiresVerification: true, email }`.
  - `POST /api/v1/auth/verify-email` claims the token via atomic `consumeVerificationToken` (`GETDEL`), checks email uniqueness inside `prisma.$transaction`, executes the shared `createVerifiedUserWithWelcomeGrant` helper (`User` with `emailVerifiedAt = new Date()`, `Wallet` with `balance: 5`, `+5 WELCOME_GRANT` `TokenTransaction`), and returns `200 OK { token, user, wallet }`.
  - `POST /api/v1/auth/resend-verification` rotates the verification token for an active pending email (invalidating the previous token if tracked via `auth:verify-latest:<email>`), enforces the 60s cooldown (`429`), and returns generic `200` if no pending signup exists to avoid email enumeration.
- **Rationale:** Solves the Guest (3T) vs. Registered Unverified (0T) UX conflict cleanly, prevents unverified/fake user rows from polluting PostgreSQL `users`, and reuses the battle-tested `GETDEL` concurrency protection already proven in `PasswordResetService`.
- **Alternative Considered:** Creating unverified `User` rows in PostgreSQL with `balance: 0`. Rejected by owner because seeing `0` tokens after registering feels worse than unlogged `3`-token Guest demo.

### Decision 3: OAuth-Ready Schema & Shared Verified-Account Helper
- **Choice:** Perform one backward-compatible Prisma migration now:
  - Alter `User`: `passwordHash String?` (nullable), `emailVerifiedAt DateTime?`.
  - Migration SQL backfills existing non-guest `users` (`WHERE email <> 'guest@polaris.audio' AND email_verified_at IS NULL`) with `email_verified_at = created_at` so existing accounts remain valid.
  - Add `AuthAccount` (`auth_accounts`): `id`, `userId`, `provider` (e.g., `'google'`), `providerAccountId`, `createdAt`, `@@unique([provider, providerAccountId])`, `@@index([userId])`.
  - Extract `createVerifiedUserWithWelcomeGrant(tx, { name, email, passwordHash = null, emailVerifiedAt = new Date(), authAccount = null })` for `EmailVerificationService` now and Google OAuth callback later.
  - Guard `AuthController.login` and `AuthController.changePassword` whenever `user.passwordHash` is `null` before calling `bcrypt.compare`.
- **Rationale:** Adding Google OAuth later becomes purely additive (routes + OIDC verification + UI button) with zero database migrations or `bcrypt` null crashes.

### Decision 4: Live E2E & Integration Test Compatibility
- **Choice:**
  - Backend integration/unit tests capture verification & reset tokens directly via `EmailDeliveryService`'s in-process capture store (`NODE_ENV=test`).
  - For live browser E2E (`frontend/scripts/e2e/`), where Playwright talks to a separate running backend process over HTTP, enable a strictly test-gated transport (`EMAIL_TRANSPORT=capture` with a test-only inspection endpoint mounted **only** when `EMAIL_TRANSPORT === 'capture' && NODE_ENV !== 'production'`, or capture file/Redis key read by the harness) so `E2E-01`–`E2E-10` verify the real `/register` -> `/verify-email` flow end-to-end without calling live Resend or shipping test endpoints in production.
- **Rationale:** Allows all 10 live browser E2E journeys to test real registration + email verification without breaking isolation or risking production exposure.

## Risks / Trade-offs

- **Resend Domain Requirement** -> Resend requires a verified custom domain (`SPF`/`DKIM`) to send to arbitrary recipient addresses in production; without a verified domain, sandbox keys only deliver to the account owner's email. *Mitigation:* Document DNS & `.env` setup clearly and keep `EMAIL_TRANSPORT=capture` for dev/CI.
- **Pending Redis Eviction / Restart Loss** -> If Redis is restarted while a user hasn't clicked their link within 60 minutes, their pending registration expires and they must resubmit `/register`. *Mitigation:* 60-minute TTL is short-lived and users haven't paid/created data yet; clearly communicate 60-minute expiry on the check-inbox UI.
- **Breaking Existing Auth Tests** -> Changing `POST /auth/register` (`202` pending instead of `201` + JWT) and removing `resetToken` from `/forgot-password` affects `01_auth.test.js`, `09_*`, `10_*`, `23_*`, `31_*`, and the E2E signup helper. *Mitigation:* Explicitly schedule updating those tests in `tasks.md` using the new capture adapter and verification flow.
- **ForgotPassword UX Without Token in Response** -> `ForgotPasswordModal.vue` previously auto-filled or accepted a returned token for demo ease; with email delivery, users receive a `/reset-password?token=...` (or `/login?resetToken=...`) link in email. *Mitigation:* Support reading `?resetToken=` (or dedicated modal/route state) directly from the emailed link in `LoginView.vue` / `ForgotPasswordModal.vue`.

## Migration Plan

1. Update `backend/prisma/schema.prisma` and generate Prisma migration via `npx prisma migrate dev` including the backfill `UPDATE users SET email_verified_at = created_at WHERE email <> 'guest@polaris.audio' AND email_verified_at IS NULL;` (never hand-edit applied migrations).
2. Add `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `APP_BASE_URL` (and test-only `EMAIL_TRANSPORT`) to `.env.example` and `docker-compose.yml`.
3. Implement backend services/controllers/routes, update frontend views/router, then migrate auth integration tests and E2E helper in one coordinated wave.
4. Rollback: Revert commit and roll back the migration; existing backfilled `User` rows preserve `passwordHash` so local logins remain intact.
