# Tasks

## 1. Configuration & Dependencies

- [x] 1.1 Install `google-auth-library` in `backend/package.json` and document `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI` in `.env.example` and `docker-compose.yml`; verify `npm install` resolves cleanly and env entries exist in both files.

## 2. Backend Google OAuth PKCE & Identity Resolution

- [x] 2.1 Implement `backend/src/services/googleOAuthService.js` (configuration check, 10-minute PKCE S256 + CSRF `state` generation & atomic `GETDEL` consumption in Redis/memory, injectable `OAuth2Client` code exchange + OIDC ID token verification checking `aud`/`iss`/`email_verified`, and 2-minute atomic handoff `code` store); verify unit tests pass for PKCE challenge, replay protection, expired state/code rejection, and unconfigured fail-closed behavior.
- [x] 2.2 Add Google account resolution/auto-linking transaction logic (match existing `(provider: 'google', providerAccountId)` -> match verified email on existing `User` & link `AuthAccount` -> provision brand-new user via `createVerifiedUserWithWelcomeGrant` with `passwordHash: null` -> reject `guest@polaris.audio` and `SUSPENDED` accounts) and verify PostgreSQL transaction integrity & anti-duplicate-grant tests pass.
- [x] 2.3 Add `AuthController` handlers and `/api/v1/auth` routes (`GET /providers`, `GET /google`, `GET /google/callback`, `POST /google/exchange`) in `backend/src/controllers/authController.js` and `backend/src/routes/authRoutes.js`; verify supertest integration tests pass across `503` unconfigured, `302` redirect, callback error redirects, `200` single-use exchange, `400` replay exchange, `SUSPENDED` block, and existing `01_auth.test.js` / `23_whitebox_auth_controller.test.js`.

## 3. Frontend Google Sign-In & Callback Flow

- [x] 3.1 Create `frontend/src/views/GoogleCallbackView.vue` and register `/auth/google/callback` in `frontend/src/router/index.js` to submit `?code=` to `POST /api/v1/auth/google/exchange`, invoke `authStore.setAuth`, route based on role (`/dashboard` vs `/admin/users`), and render an actionable error screen on invalid/missing codes; verify with Vitest unit tests in `frontend/tests/authViews.test.mjs`.
- [x] 3.2 Update `frontend/src/views/LoginView.vue` and `frontend/src/views/RegisterView.vue` to fetch `GET /api/v1/auth/providers`, render the Google OAuth button (`"Masuk dengan Google"` / `"Daftar dengan Google"`) redirecting to `/api/v1/auth/google` when `googleEnabled` is `true`, and display friendly `?oauthError=` banners on `/login`; verify with Vitest (`npm test` in `frontend/`) and `npm run build`.

## 4. End-to-End & Regression Verification

- [x] 4.1 Run full backend (`POLARIS_FAST_STEM_MODE=1 npm test` in `backend/`) and frontend (`npm test` + `npm run build` in `frontend/`) suites cleanly with zero regressions after all changes.
