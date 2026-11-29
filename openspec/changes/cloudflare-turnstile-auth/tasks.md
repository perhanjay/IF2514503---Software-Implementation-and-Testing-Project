# Tasks

## 1. Configuration & Runtime Discovery

- [x] 1.1 Document `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` (including Cloudflare's official local test keys note) in `.env.example` and pass both variables through `docker-compose.yml` for the `backend` service; verify `docker compose config` parses cleanly without missing variable errors.

## 2. Backend Turnstile Service & Auth Route Guard

- [x] 2.1 Implement `backend/src/services/turnstileService.js` (configuration/partial-config state checks, bounded 5s `fetch` call to `https://challenges.cloudflare.com/turnstile/v0/siteverify`, client IP extraction, expected `action` validation, and injectable verifier test hook); verify unit tests pass covering unconfigured bypass, partial-config `503`, valid token pass, action mismatch rejection (`403`), failed challenge (`403`), and upstream timeout/error (`503`).
- [x] 2.2 Implement `requireTurnstile(expectedAction)` middleware in `backend/src/middlewares/turnstile.js`, extend `AuthController.getAuthProviders` (`GET /api/v1/auth/providers`) to return `{ googleEnabled, turnstileEnabled, turnstileSiteKey }`, and attach `requireTurnstile` to `POST /register`, `POST /resend-verification`, `POST /forgot-password`, and `POST /login` in `backend/src/routes/authRoutes.js` (leaving `/google` and `/guest-session` ungated); verify supertest integration tests cover all 4 protected routes, `/providers`, and non-regression of `guest-session` / Google OAuth.

## 3. Frontend Turnstile Widget & Auth Views

- [ ] 3.1 Create shared provider discovery helper (`frontend/src/composables/useAuthProviders.js`) and update `frontend/src/components/auth/GoogleOAuthButton.vue` to reuse cached `GET /api/v1/auth/providers` results; create `frontend/src/components/auth/TurnstileWidget.vue` (singleton `?render=explicit` Cloudflare script loader, `appearance: 'always'`, `theme: 'light'`, `size: 'flexible'`, `action` prop, `reset()` exposure, and `remove()` cleanup on unmount) with unit tests in `frontend/tests/authViews.test.mjs`.
- [ ] 3.2 Integrate `TurnstileWidget.vue` into `frontend/src/views/LoginView.vue`, `frontend/src/views/RegisterView.vue` (both signup and resend-verification forms), and `frontend/src/components/auth/ForgotPasswordModal.vue`, disabling submission until a token is ready when `turnstileEnabled` is `true`, attaching `turnstileToken` to payloads, and resetting the widget after completion or error; verify with Vitest (`npm test` in `frontend/`) and `npm run build`.

## 4. End-to-End Integration Check

- [ ] 4.1 Run full backend (`POLARIS_FAST_STEM_MODE=1 npm test` in `backend/`) and frontend (`npm test` + `npm run build` in `frontend/`) suites cleanly with zero regressions after all tasks complete.
