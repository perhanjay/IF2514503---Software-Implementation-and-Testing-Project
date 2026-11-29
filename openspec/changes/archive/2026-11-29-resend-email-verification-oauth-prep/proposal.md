# Proposal

## Why

Polaris Audio currently issues 5 free tokens immediately upon registration without verifying email ownership—exposing expensive DSP/AI compute (5-token Stem Separation and Session Repair) to disposable-email abuse—and returns raw `resetToken` secrets directly in the `POST /api/v1/auth/forgot-password` HTTP JSON response because no email provider is configured. At the same time, the `User` schema requires a non-null `passwordHash` with no external provider linkage, which would require breaking schema/auth rework before Google OAuth can be added next.

## What Changes

- Introduce a `EmailDeliveryService` abstraction with a **Resend** adapter for production/configured environments and an in-memory capture adapter for automated testing and offline local verification.
- **BREAKING**: Change `POST /api/v1/auth/register` to use **Verify-Before-Login (Pending Signup)** semantics: store pending signup state + SHA-256 verification token in Redis (with memory fallback), send a verification email via `EmailDeliveryService`, and defer PostgreSQL `User`, `Wallet` (`5` tokens), `WELCOME_GRANT`, and JWT issuance until email verification completes—preventing newly registered unverified users from seeing a `0`-token state inferior to the existing 3-token Guest session.
- Add email verification endpoints (`POST /api/v1/auth/verify-email` and `POST /api/v1/auth/resend-verification` with rate limiting) and frontend verification/check-inbox flows (`VerifyEmailView.vue` and updated `RegisterView.vue`).
- **BREAKING**: Remove raw `resetToken` from `POST /api/v1/auth/forgot-password` JSON responses and deliver reset links exclusively through `EmailDeliveryService`; capture issued tokens via the test-only adapter in automated integration tests.
- Prepare the database and auth guards for future **Google OAuth** without exposing OAuth endpoints yet: make `User.passwordHash` nullable, add `User.emailVerifiedAt`, create an `auth_accounts` (`AuthAccount`) table, guard `bcrypt.compare` against `null` `passwordHash` in `login` and `changePassword`, and centralize verified-user `+5` welcome-grant initialization.
- Preserve existing **Guest Session** (`3` demo tokens on `guest@polaris.audio`) behavior unchanged.

## Capabilities

### New Capabilities
- `email-delivery`: Transactional email dispatch contract supporting a Resend provider adapter and a test-only capture adapter for verification and password-recovery links.
- `account-verification-and-recovery`: Verify-before-login pending registration, single-use atomic email verification granting `+5` welcome tokens on account creation, resend throttling, and email-delivered password recovery without exposing reset tokens in API responses.
- `oauth-identity-foundation`: Multi-provider user identity schema (`AuthAccount`, nullable `passwordHash`, `emailVerifiedAt`), centralized welcome-grant seeding, and passwordless-account guards preparing Polaris Audio for future Google OAuth login/linking.

### Modified Capabilities
<!-- None: no durable OpenSpec capability specifications existed prior to this change. -->

## Impact

- **Database (`backend/prisma/schema.prisma`):** New Prisma migration updating `User` (`passwordHash` nullable, `emailVerifiedAt` added) and adding `AuthAccount` (`provider`, `providerAccountId`, `userId`).
- **Backend (`backend/src/`):** New `emailDeliveryService.js` and `emailVerificationService.js` (or shared single-use token store alongside `passwordResetService.js`), updates to `authController.js`, `authRoutes.js`, `middlewares/auth.js`, and new `resend` dependency in `backend/package.json`.
- **Frontend (`frontend/src/`):** Updates to `RegisterView.vue` (check-inbox + resend flow), `LoginView.vue` / `ForgotPasswordModal.vue`, `AppNavbar.vue` (passwordless guard awareness), `router/index.js`, and new `VerifyEmailView.vue`.
- **Configuration & Testing:** New `.env` variables (`RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `APP_BASE_URL` / `CLIENT_URL`); updates to backend auth/lifecycle tests (`01_auth.test.js`, `09_*`, `10_*`, `23_*`, `31_*`) and live E2E harness signup helper (`frontend/scripts/e2e/`) to use captured verification emails rather than relying on immediate JWT/welcome tokens from `/register` or `resetToken` in `/forgot-password` JSON.
