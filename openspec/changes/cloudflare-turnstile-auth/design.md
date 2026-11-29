# Design

## Context

Polaris Audio exposes interactive auth forms in `frontend/src/views/LoginView.vue`, `frontend/src/views/RegisterView.vue`, and `frontend/src/components/auth/ForgotPasswordModal.vue`, alongside Google OAuth discovery via `GET /api/v1/auth/providers` and auto-bootstrapped guest sessions (`POST /api/v1/auth/guest-session` across Studio views). See `proposal.md` for motivation and endpoint scope.

## Goals / Non-Goals

**Goals:**
- Enforce server-side Cloudflare Turnstile `siteverify` verification on `register`, `resend-verification`, `forgot-password`, and `login` whenever keys are configured.
- Keep zero-config local/dev environments and all existing integration test suites passing untouched when Turnstile keys are omitted, while still supporting official Cloudflare dummy test keys (`1x...` pass / `2x...` fail) for browser testing.
- Share `/api/v1/auth/providers` runtime discovery across `GoogleOAuthButton.vue` and Turnstile widgets so toggling or rotating `TURNSTILE_*` env vars requires only backend env reload rather than a frontend Vite rebuild.
- Manage simultaneous explicit Turnstile widgets cleanly (`render` / `reset` / `remove`), including inside `ForgotPasswordModal` on `/login` and multi-step `RegisterView` (signup -> resend verification).

**Non-Goals:**
- Protecting `GET /api/v1/auth/google` (covered by Google's consent challenge) or `POST /api/v1/auth/guest-session` (called automatically on unauthenticated Studio view mounts).
- Adding general IP rate-limiting or Helmet CSP headers (orthogonal hardening work).
- Enforcing fail-closed startup/auth rejection when `TURNSTILE_*` variables are intentionally left unset in `production` (Option A matches existing Google OAuth opt-in behavior).

## Decisions

1. **Runtime Discovery via `GET /api/v1/auth/providers` + Shared Frontend Loader (instead of build-time `VITE_TURNSTILE_SITE_KEY`)**
   - *Rationale:* In `docker-compose.yml`, frontend and backend run as separate services. Delivering `{ turnstileEnabled, turnstileSiteKey }` from `/api/v1/auth/providers` allows updating root `.env` and restarting `backend` without rebuilding static Vite bundles, and lets a single shared frontend module (`useAuthProviders`) cache the in-flight promise so `GoogleOAuthButton` and Turnstile widgets issue at most one network request.
   - *Alternative considered:* `VITE_TURNSTILE_SITE_KEY` build env — rejected because Docker Compose users would need frontend container rebuilds and could fall out of sync with backend `TURNSTILE_SECRET_KEY`.

2. **Route-Level Middleware `requireTurnstile(expectedAction)` + Injectable `TurnstileService`**
   - *Rationale:* Attaching `requireTurnstile('register' | 'resend_verification' | 'forgot_password' | 'login')` directly on `backend/src/routes/authRoutes.js` rejects missing/invalid bot tokens before `AuthController` hashes passwords, queries Prisma, or sends emails. `TurnstileService` exposes an injectable verifier/fetch seam (matching `GoogleOAuthService` / `EmailDeliveryService` test hooks) with a bounded `AbortController` timeout (`5000ms`), client IP forwarding (`cf-connecting-ip` / `req.ip`), and `expectedAction` validation when Cloudflare returns `action`.
   - *Alternative considered:* Inline verification inside each controller method — rejected because it duplicates error handling and leaves each handler responsible for short-circuiting early.

3. **Explicit Cloudflare Script Loader & Reusable `TurnstileWidget.vue` (`appearance: 'always'`, `theme: 'light'`, `size: 'flexible'`)**
   - *Rationale:* `LoginView.vue` can mount both login form and `ForgotPasswordModal.vue`, and `RegisterView.vue` swaps from registration to resend-verification state. Using Cloudflare's `?render=explicit` API with a singleton script-loader promise avoids duplicate `<script>` tags, binds callbacks cleanly per component instance, aligns visually with Polaris Audio's paper/bone light surface (`DESIGN.md`), calls `turnstile.reset(widgetId)` after every API submit/error so single-use tokens never trigger stale `timeout-or-duplicate` failures, and calls `turnstile.remove(widgetId)` on unmount/modal close.
   - *Alternative considered:* Implicit `.cf-turnstile` DOM scanning or `appearance: 'interaction-only'` — rejected because SPA route/modal transitions often miss implicit scans and visible light widgets give deterministic user & QA verification.

## Risks / Trade-offs

- **Misconfigured single key (only `SITE_KEY` or only `SECRET_KEY` set):** Could silently leave forms unprotected or unusable → Mitigation: reject partial configuration with HTTP `503` in `TurnstileService` configuration guards and report `turnstileEnabled: false` safely.
- **Cloudflare `siteverify` outage or slow response:** Could stall auth requests indefinitely → Mitigation: enforce a `5s` timeout via `AbortController` and fail closed (`503`) so bots cannot bypass verification during timeouts.
- **Action field absent on dummy vs real keys:** Cloudflare's official dummy always-pass secret (`1x0000000000000000000000000000000AA`) may omit `action` in `siteverify`, whereas production secret keys require strict binding → Mitigation: pass `action` on `turnstile.render(..., { action })` and require a matching non-empty `payload.action` for all non-dummy secret keys, allowing omitted `action` only when using Cloudflare's official dummy test secret.
