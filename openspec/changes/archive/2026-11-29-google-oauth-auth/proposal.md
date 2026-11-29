# Proposal

## Why

Polaris Audio already prepared its PostgreSQL schema (`User.passwordHash` nullable, `User.emailVerifiedAt`, `AuthAccount` table), `createVerifiedUserWithWelcomeGrant`, and UI passwordless-account guards, yet audio engineers still cannot sign up or log in with their Google account. Enabling Google OAuth 2.0 eliminates email-verification friction for first-time Google users while granting the same single 5-token welcome bonus and preserving instant 3-token Guest access.

## What Changes

- Add Google OAuth 2.0 Authorization Code + PKCE server-side endpoints under `/api/v1/auth`:
  - `GET /api/v1/auth/providers` returning public provider readiness (`{ googleEnabled }`).
  - `GET /api/v1/auth/google` generating single-use CSRF `state` and PKCE `code_verifier` (Redis with memory fallback, 10-minute TTL) and redirecting to Google's consent screen.
  - `GET /api/v1/auth/google/callback` exchanging the authorization code, cryptographically verifying Google's OIDC ID token (`aud`, `iss`, `sub`, `email`, `email_verified`), provisioning or auto-linking verified accounts, enforcing `SUSPENDED` account blocks, and redirecting to the frontend callback with a short-lived one-time opaque exchange code (`2`-minute TTL, never raw JWT in URL query params).
  - `POST /api/v1/auth/google/exchange` atomically claiming the opaque handoff code (`GETDEL`) and returning the standard Polaris JWT, serialized `user` (`hasPassword`, `emailVerified`, `providers`), and `wallet` payload.
- Add Google OAuth configuration variables (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`) to `.env.example` and `docker-compose.yml`, failing closed cleanly when unconfigured.
- Add frontend Google sign-in/sign-up CTA in `LoginView.vue` and `RegisterView.vue` plus a dedicated `/auth/google/callback` route (`GoogleCallbackView.vue`) to complete token exchange and handle canceled/error redirects.
- Keep Cloudflare Turnstile bot protection out of scope (handled in a dedicated subsequent change).

## Capabilities

### New Capabilities
- `google-oauth-auth`: Server-driven Google OAuth 2.0 PKCE authentication, OIDC ID token verification, verified-email account auto-linking (`AuthAccount`), single-use opaque code-to-JWT exchange, and frontend Google login/callback UX.

### Modified Capabilities
- None (existing `oauth-identity-foundation` requirements already specify nullable `passwordHash`, `AuthAccount`, passwordless guards, and `createVerifiedUserWithWelcomeGrant`).

## Impact

- **Backend (`backend/`):** `package.json` (`google-auth-library`), `src/services/googleOAuthService.js`, `src/controllers/authController.js`, `src/routes/authRoutes.js`, integration & white-box test suites.
- **Frontend (`frontend/`):** `src/views/LoginView.vue`, `src/views/RegisterView.vue`, `src/views/GoogleCallbackView.vue`, `src/router/index.js`, `tests/authViews.test.mjs`.
- **Config & Infra:** `.env.example`, `docker-compose.yml` (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`). No new Prisma schema migration is required because `AuthAccount` and nullable `User.passwordHash` already exist.
