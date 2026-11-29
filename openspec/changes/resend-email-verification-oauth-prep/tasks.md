# Tasks

## 1. Database Schema & Configuration Setup

- [x] 1.1 Add `resend` to `backend/package.json` and document `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `APP_BASE_URL`, and test-only `EMAIL_TRANSPORT` in `.env.example` and `docker-compose.yml` (verify `npm install` resolves without peer errors and config entries are present).
- [x] 1.2 Update `backend/prisma/schema.prisma` to make `User.passwordHash` nullable (`String?`), add `User.emailVerifiedAt` (`DateTime?`), and add `AuthAccount` (`auth_accounts`) with `@@unique([provider, providerAccountId])` and `onDelete: Cascade`; verify `npx prisma validate` succeeds.
- [x] 1.3 Generate Prisma migration via `npx prisma migrate dev` with an idempotent SQL backfill setting `email_verified_at = created_at` for existing non-guest users; verify `npx prisma generate` and migration deploy cleanly on the local database.

## 2. Backend Email Delivery, Verification & OAuth-Ready Auth

- [x] 2.1 Implement `backend/src/services/emailDeliveryService.js` (`sendVerificationEmail`, `sendPasswordResetEmail` via Resend when configured, fail-closed in production when missing `RESEND_API_KEY`, plus test-only capture outbox `getCapturedEmails` / `getLastCapturedEmail` / `clearCapturedEmails`) with unit tests verifying Resend vs capture vs fail-closed branches.
- [x] 2.2 Implement `backend/src/services/emailVerificationService.js` (SHA-256 token hashing, 60-minute TTL in Redis with memory fallback, atomic `GETDEL` single-claim, token rotation via `auth:verify-latest:<email>`, and 60s resend cooldown) with focused unit tests verifying expiry, rotation, cooldown, and concurrent single-claim behavior.
- [x] 2.3 Extract shared transactional helper `createVerifiedUserWithWelcomeGrant` (creating `User`, `Wallet` with `balance: 5`, `+5 WELCOME_GRANT` `TokenTransaction`, and optional `AuthAccount`) and verify PostgreSQL rollback integrity when ledger persistence fails.
- [x] 2.4 Update `AuthController` (`backend/src/controllers/authController.js`) and `authRoutes.js`:
  - Update `register` to queue pending signup, send verification email, and return `202` `{ requiresVerification: true, email }` without issuing a JWT or DB user yet (keeping `guestSession` `3`-token flow unchanged).
  - Add `POST /api/v1/auth/verify-email` (`verifyEmail`) claiming the token atomically and issuing JWT + `5`-token wallet via `createVerifiedUserWithWelcomeGrant`.
  - Add `POST /api/v1/auth/resend-verification` (`resendVerification`) enforcing `429` cooldown and non-enumerating responses.
  - Update `forgotPassword` to dispatch via `EmailDeliveryService` and omit `resetToken` from JSON responses.
  - Add null-password guards in `login`, `forgotPassword`, and `changePassword` for future passwordless OAuth users.
  - Update & run backend auth/white-box tests (`01_auth.test.js`, `09_business_logic_lifecycle_paket3.test.js`, `10_features_paket4.test.js`, `23_whitebox_auth_controller.test.js`, `31_auth_transaction_integrity.test.js`) extracting tokens from `EmailDeliveryService` capture outbox until all pass.
- [x] 2.5 Mount a strictly non-production, `EMAIL_TRANSPORT=capture`-only test inspection helper for live Chromium E2E test runs and verify requests to it return `404` when `NODE_ENV === 'production'` or capture mode is off.

## 3. Frontend Verification & Recovery UX

- [x] 3.1 Update `frontend/src/views/RegisterView.vue` to render an editorial check-inbox state upon HTTP `202` (`requiresVerification: true`) with target email, 60-minute expiry notice, and cooldown-aware "Kirim Ulang Email Verifikasi" action; verify in `frontend/tests/authViews.test.mjs`.
- [x] 3.2 Create `frontend/src/views/VerifyEmailView.vue` and register `/verify-email` in `frontend/src/router/index.js` to submit `?token=` to `/api/v1/auth/verify-email`, call `authStore.setAuth`, and navigate to `/dashboard` (handling invalid/expired errors cleanly); verify with Vitest unit tests.
- [x] 3.3 Update `frontend/src/components/auth/ForgotPasswordModal.vue` and `frontend/src/views/LoginView.vue` to consume emailed `/login?resetToken=` links cleanly without expecting `resetToken` in `/forgot-password` responses; verify with `frontend/tests/authViews.test.mjs`.
- [x] 3.4 Guard `frontend/src/components/AppNavbar.vue` account security tab when a user account has no local password (`hasPassword === false`), ready for Google OAuth users; verify with Vitest (`npm test` in `frontend/`) and `npm run build`.

## 4. End-to-End Integration Verification

- [ ] 4.1 Update the live browser E2E signup helper (`frontend/scripts/e2e/`) to complete email verification through the capture flow and pass `E2E-01` and `E2E-08` against live PostgreSQL, Redis, and MinIO. *(Deferred on this branch: `frontend/scripts/e2e/` is not tracked on base `143e458`)*
- [x] 4.2 Run full backend (`npm test` in `backend/`) and frontend (`npm test` + `npm run build` in `frontend/`) suites cleanly after all changes.
