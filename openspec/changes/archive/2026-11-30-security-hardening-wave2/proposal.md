# Proposal

## Why

The security audit on `master` identified four High-severity architectural vulnerabilities and two Medium-severity perimeter/exposure gaps that remain after Wave 1:
1. **Shared guest account (`guest@polaris.audio`):** `POST /api/v1/auth/guest-session` issues a 30-day JWT for a single shared user across all public visitors, exposing every guest's uploaded audio sessions, stems, and wallet to horizontal IDOR across strangers.
2. **Memory-exhaustion & ZIP bomb upload DoS:** Both `sessionRoutes.js` (up to 50 x 500 MB) and `workbenchRoutes.js` (100 MB) use `multer.memoryStorage()`, and `SessionService.uploadDirect` decompresses ZIP entries in RAM via `AdmZip(file.buffer)` without entry/ratio/uncompressed size caps or path-traversal validation.
3. **Wildcard CORS & unauthenticated Socket.IO:** `app.use(cors())` accepts any cross-origin site (`*`), and `SocketIOServer` in `server.js` falls back to `origin: '*'` with zero socket authentication on `connection`.
4. **Missing IP rate limiting & Account Lockout DoS:** There is no global or auth IP rate limiting (notably `POST /api/v1/auth/forgot-password` and `/guest-session`), and `LoginRateLimiter` locks purely by email so attackers can lock out legitimate users or run credential-stuffing across emails from one IP.
5. **Perimeter security headers & error/health leakage:** Express and Nginx lack defensive security headers (`helmet` / Nginx directives), while `/api/health` and the Express global error handler expose raw internal `err.message` strings in production.

## What Changes

- **BREAKING** Isolate guest sessions per visitor in `AuthController.guestSession`:
  - Generate an isolated `User` record (`guest-<uuid>@guest.polaris.audio`) with `3` demo tokens and a `7d` JWT (`{ isGuest: true }`), replacing the shared `guest@polaris.audio` account.
  - Recognize both legacy `guest@polaris.audio` and `*@guest.polaris.audio` via shared `isGuestEmail()` helpers across backend (`middlewares/auth.js`, `authController.js`, `googleOAuthService.js`) and frontend (`auth.js`, `AppNavbar.vue`, `DashboardView.vue`, `BillingView.vue`, `router/index.js`).
  - Block direct registration (`409`), password reset token issuance, email verification, and Google OAuth for all reserved guest emails, and rate-limit `POST /api/v1/auth/guest-session` by IP.
- Switch Multer uploads in `sessionRoutes.js` and `workbenchRoutes.js` from `memoryStorage()` to bounded `diskStorage()` with strict per-file, cumulative request, and cleanup-on-finish/error guarantees, plus ZIP bomb & zip-slip guards (`AdmZip`) checking entry headers and post-decompression byte totals before ingestion.
- Enforce strict CORS allowlist resolution (`ALLOWED_ORIGINS`, `CLIENT_URL`, `APP_BASE_URL`, dev localhost only when `NODE_ENV !== 'production'`) on both Express and Socket.IO, plus JWT + revocation + active-status authentication middleware on Socket.IO connections (`io.use`).
- Add `express-rate-limit` (backed by Redis when ready outside tests) for global `/api/v1` API traffic and strict auth endpoints (`/login`, `/register`, `/resend-verification`, `/forgot-password`, `/reset-password`, `/guest-session`), plus per-email silent cooldown on `forgot-password` and `(email, clientIp)` lockout scoping in `LoginRateLimiter` to prevent cross-IP Account Lockout DoS.
- Add `helmet` middleware, `trust proxy` configuration, `frontend/nginx.conf` security headers, and production error/`/api/health` message sanitization in `backend/src/app.js`.

## Capabilities

### New Capabilities
- `guest-session-isolation`: Per-visitor isolated guest account creation (`guest-<uuid>@guest.polaris.audio`), 7-day JWT expiration, IP rate limiting, and reserved guest domain protection across auth flows.
- `upload-dos-and-zip-protection`: Disk-backed bounded Multer uploads with guaranteed temporary file cleanup and ZIP bomb / zip-slip decompression limits for `upload-direct` and `workbench`.
- `api-perimeter-and-rate-limiting`: CORS origin allowlist, authenticated Socket.IO handshake, IP/credential rate limiting with anti-lockout DoS scoping, `helmet` & Nginx security headers, and production `/api/health` / error sanitization.

### Modified Capabilities
- None (none of the existing main specs under `openspec/specs/` specify guest isolation, upload storage/ZIP limits, CORS/Socket.IO, or global rate limiting).

## Impact

- **Backend (`backend/`):** `package.json`, `src/app.js`, `src/server.js`, `src/middlewares/auth.js`, `src/middlewares/rateLimit.js` (new), `src/middlewares/uploadTempCleanup.js` (or in upload helper), `src/config/cors.js` (new), `src/config/guest.js` (new), `src/controllers/authController.js`, `src/controllers/sessionController.js`, `src/routes/authRoutes.js`, `src/routes/sessionRoutes.js`, `src/routes/workbenchRoutes.js`, `src/services/sessionService.js`, `src/services/workbenchService.js`, `src/services/googleOAuthService.js`, `src/services/loginRateLimiter.js`, `tests/helpers/testDb.js`, existing affected tests + new security test suites.
- **Frontend (`frontend/`):** `nginx.conf`, `src/stores/auth.js`, `src/router/index.js`, `src/components/AppNavbar.vue`, `src/views/DashboardView.vue`, `src/views/BillingView.vue`, `tests/authStore.test.mjs`.
- **Database:** No Prisma schema migration required.
