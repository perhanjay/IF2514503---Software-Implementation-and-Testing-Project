# Design: Security Hardening Wave 2

## Context

Following Wave 1 (`payment-and-ledger-security` and `container-build-hygiene`), Wave 2 addresses the High-severity runtime/API perimeter findings and HTTP security header / error leakage gaps in `master` without altering database schemas (`prisma/schema.prisma`) or breaking existing authenticated studio workflows.

## Goals / Non-Goals

### Goals
- Isolate every visitor's instant guest session into a dedicated `guest-<uuid>@guest.polaris.audio` account (`7d` JWT, `3` demo tokens) while keeping existing `isGuest` UX seamless.
- Replace in-memory Multer buffers and unbounded ZIP decompression with `os.tmpdir()` disk storage, strict size/entry/ratio/traversal limits, and guaranteed file cleanup.
- Lock down CORS (`app.js` and `server.js`) to explicit origin allowlists and enforce JWT + revocation + suspension checks on Socket.IO connections.
- Add IP-based `express-rate-limit` middleware (Redis-backed outside tests, memory fallback in tests) across `/api/v1` and `/api/v1/auth/*`, add silent per-email cooldown to `forgot-password`, and scope `LoginRateLimiter` by `(email, clientIp)`.
- Apply `helmet`, `trust proxy`, Nginx headers, and `NODE_ENV=production` error/`/api/health` sanitization.

### Non-Goals
- Docker Compose service password hardening (`requirepass` on Redis, MinIO credential changes), `bcrypt` 12-round upgrade, OAuth account enumeration message unification, `sessionController` input schema tightening, and S3 retention cron cleanup (Wave 3).
- Cookie-based HttpOnly JWT migration on frontend (`localStorage` refactor).

## Decisions

### 1. Zero-Migration Guest Isolation (`guest-<uuid>@guest.polaris.audio`)
- Instead of adding a database migration column, `src/config/guest.js` defines `GUEST_LEGACY_EMAIL = 'guest@polaris.audio'`, `GUEST_EMAIL_DOMAIN = '@guest.polaris.audio'`, `isGuestEmail(email)`, and `createGuestEmail()`.
- `AuthController.guestSession` creates a fresh user inside `prisma.$transaction` with `email: createGuestEmail()`, `wallet.balance = 3`, `WELCOME_GRANT` ledger row, and `signAuthToken(user, '7d', { isGuest: true })`.
- Both backend (`middlewares/auth.js`, `AuthController.getMe`, `AuthController.forgotPassword`, `AuthController.register`, `GoogleOAuthService`, `testDb.js`) and frontend (`authStore`, `router/index.js`, `AppNavbar`, `DashboardView`, `BillingView`) check `isGuest` claim or `isGuestEmail(user.email)`.
- `POST /api/v1/auth/guest-session` gets a strict IP rate limit (`5` req / `15 min`) to prevent demo-token database farming.

### 2. Disk-Backed Multer + Dual `path`/`buffer` Support
- `sessionRoutes.js` uses `multer.diskStorage` into an isolated temp prefix inside `os.tmpdir()` with `fileSize: 250 MB` and `files: 50`, plus a post-Multer cumulative request byte check (`<= 500 MB`) and `res.on('finish' | 'close')` temp-file cleanup middleware.
- `workbenchRoutes.js` similarly uses `multer.diskStorage` (`fileSize: 100 MB`, `files: 1`) with guaranteed cleanup.
- `SessionService.uploadDirect` and `WorkbenchService.validateUploadedAudio` read from `file.path` via `fs/promises` (`readFile` or `parseFile` / S3 put) when `file.path` is present, while continuing to accept `file.buffer` so existing whitebox unit tests remain valid without rewriting mocks.
- ZIP validation checks `zip.getEntries()` metadata (`isDirectory`, traversal `..` or leading `/` or drive letters, entry count <= `200`, audio entries <= `50`, declared entry uncompressed size <= `250 MB`, cumulative declared <= `500 MB`, compression ratio <= `20:1` for entries/archives > `10 MB` uncompressed) BEFORE calling `entry.getData()`, then verifies actual `audioBuffer.length` matches caps during extraction.

### 3. CORS Allowlist + Socket.IO Auth
- `src/config/cors.js` builds `allowedOrigins` from `ALLOWED_ORIGINS` (comma-separated), `CLIENT_URL`, and `APP_BASE_URL`, automatically adding `http://localhost:5173`, `http://localhost:5174`, `http://127.0.0.1:5173`, `http://127.0.0.1:5174` only when `NODE_ENV !== 'production'`.
- Express `cors({ origin })` allows requests without an `Origin` header (server-to-server, curl, Midtrans webhooks) and allows/rejects browser origins via `allowedOrigins.has(origin)` (`callback(null, false)` returns no ACAO header cleanly instead of throwing 500!).
- `SocketIOServer` reuses the exact same `cors` origin validator and registers `io.use(authenticateSocket)` verifying `handshake.auth?.token` or `handshake.headers?.authorization`, checking user existence, `SUSPENDED` status, and `TokenRevocationService.isTokenRevoked`.

### 4. Layered Rate Limiting & Anti-Lockout DoS
- `src/middlewares/rateLimit.js` provides `createRateLimiter({ windowMs, max, prefix, keyGenerator })` built on `express-rate-limit`. In non-test runtimes when Redis is ready, it uses a compact Redis `sendCommand`/INCR+PEXPIRE store adapter; in tests (unless `ENABLE_RATE_LIMIT_IN_TESTS=1`), limiters bypass transparently so existing integration suites are unaffected while dedicated rate-limit integration tests can enable and assert `429` behavior deterministically.
- `AuthController.forgotPassword` adds a silent per-email Redis/memory cooldown (`60s`) matching `EmailVerificationService` concepts without returning `429` for per-email hits (preventing account enumeration while blocking inbox bombing), while IP-level `/forgot-password` hits enforce `429` (`5 req / 15 min` per IP).
- `LoginRateLimiter` accepts optional `clientIp` (`isLocked(email, clientIp)`, `recordFailedAttempt(email, clientIp)`, `resetAttempts(email, clientIp)`). When `clientIp` is supplied (as in `AuthController.login`), lock keys scope to `${normalizedEmail}:${clientIp}`, eliminating cross-IP Account Lockout DoS while maintaining backwards compatibility for 1-argument whitebox unit tests.

### 5. Security Headers & Production Error Hygiene
- Express configures `app.set('trust proxy', 1)` and `app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }))`.
- `frontend/nginx.conf` adds `X-Content-Type-Options "nosniff"`, `X-Frame-Options "SAMEORIGIN"`, `Referrer-Policy "strict-origin-when-cross-origin"`, and `Permissions-Policy "microphone=(self), camera=(), geolocation=()"`.
- In `NODE_ENV === 'production'`, `/api/health` replaces `ERROR: ${err.message}` with `'DISCONNECTED'` (logging server-side), and the global error handler hides `status >= 500` raw `err.message` behind `'Terjadi kesalahan pada server'`.
