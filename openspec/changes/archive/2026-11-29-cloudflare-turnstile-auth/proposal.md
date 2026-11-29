# Proposal

## Why

Polaris Audio's form-driven authentication endpoints (`register`, `resend-verification`, `forgot-password`, and `login`) currently lack bot verification, leaving user sign-up, transactional email quota (`EmailDeliveryService`), and password login exposed to automated abuse and credential stuffing. Adding Cloudflare Turnstile verification across those interactive auth forms blocks automated traffic while preserving seamless zero-config local/test runs and instant Guest demo access.

## What Changes

- Add server-side Cloudflare Turnstile verification middleware/service enforcing token validation via `https://challenges.cloudflare.com/turnstile/v0/siteverify` on interactive auth endpoints:
  - `POST /api/v1/auth/register` (`action: 'register'`)
  - `POST /api/v1/auth/resend-verification` (`action: 'resend_verification'`)
  - `POST /api/v1/auth/forgot-password` (`action: 'forgot_password'`)
  - `POST /api/v1/auth/login` (`action: 'login'`)
- Keep `GET /api/v1/auth/google` (protected by Google OAuth consent + PKCE) and `POST /api/v1/auth/guest-session` (auto-bootstrapped in Studio views) out of Turnstile gating.
- Extend `GET /api/v1/auth/providers` to include `{ turnstileEnabled, turnstileSiteKey }` alongside `googleEnabled`:
  - Active when both `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` are configured (including Cloudflare's official test keys for local verification).
  - Disabled (`turnstileEnabled: false`, bypass) when both keys are unset, keeping local development and existing backend test suites green.
  - Fail-closed HTTP 503 if only one key is configured or if Cloudflare `siteverify` fails/times out while active.
- Add `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` configuration variables to `.env.example` and `docker-compose.yml` (passed to the backend so no frontend image rebuild is needed when rotating keys).
- Build a reusable Vue Turnstile widget (`appearance: 'always'`, `theme: 'light'`, `size: 'flexible'`, explicit lifecycle render/reset/remove) integrated into `LoginView.vue`, `RegisterView.vue` (signup and resend-verification steps), and `ForgotPasswordModal.vue`, backed by a shared frontend auth-provider discovery cache.

## Capabilities

### New Capabilities
- `cloudflare-turnstile-auth`: Conditional Cloudflare Turnstile bot verification (`siteverify`), `/api/v1/auth/providers` public readiness discovery, fail-closed misconfiguration/outage handling, and explicit light-theme frontend widget lifecycle across interactive auth forms.

### Modified Capabilities
- None (`GET /api/v1/auth/providers` preserves `{ googleEnabled }` and extends the JSON payload additively with `turnstileEnabled` and `turnstileSiteKey`).

## Impact

- **Backend (`backend/`):** `src/services/turnstileService.js`, `src/middlewares/turnstile.js` (or controller/middleware guard), `src/controllers/authController.js`, `src/routes/authRoutes.js`, unit & supertest integration tests.
- **Frontend (`frontend/`):** Shared auth-provider composable/store helper, `src/components/auth/TurnstileWidget.vue`, `src/components/auth/GoogleOAuthButton.vue`, `src/views/LoginView.vue`, `src/views/RegisterView.vue`, `src/components/auth/ForgotPasswordModal.vue`, Vitest unit tests (`tests/authViews.test.mjs`).
- **Config & Infra:** `.env.example`, `docker-compose.yml` (`TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`). No Prisma database schema changes required.
