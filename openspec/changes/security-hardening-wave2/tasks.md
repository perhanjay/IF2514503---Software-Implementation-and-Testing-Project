# Tasks

## 1. Guest Session Isolation

- [x] 1.1 Add `backend/src/config/guest.js` (`isGuestEmail`, `createGuestEmail`, `GUEST_EMAIL_DOMAIN`, `GUEST_LEGACY_EMAIL`) and update `AuthController.guestSession`, `AuthController.register`, `AuthController.forgotPassword`, `AuthController.getMe`, `middlewares/auth.js`, `GoogleOAuthService`, `backend/tests/helpers/testDb.js`, plus frontend `isGuest` detection (`auth.js`, `router/index.js`, `AppNavbar.vue`, `DashboardView.vue`, `BillingView.vue`) so every `POST /api/v1/auth/guest-session` creates an isolated `guest-<uuid>@guest.polaris.audio` user with a `7d` JWT and 3 demo tokens; update & add isolation/IDOR tests in `01_auth.test.js`, `14_email_delivery_and_verification.test.js`, `23_whitebox_auth_controller.test.js`, and `frontend/tests/authStore.test.mjs`.

## 2. Upload DoS & ZIP Bomb Protection

- [x] 2.1 Switch `backend/src/routes/sessionRoutes.js` and `backend/src/routes/workbenchRoutes.js` from `multer.memoryStorage()` to `multer.diskStorage()` in `os.tmpdir()` with bounded file-count, per-file size (`250 MB` session / `100 MB` workbench), cumulative request byte ceiling (`500 MB` for `upload-direct`), and guaranteed temp-file cleanup middleware; update `SessionService.uploadDirect` and `WorkbenchService` to read `file.path` (while preserving `file.buffer` compatibility) and enforce ZIP bomb & zip-slip guards (`<= 50` audio entries, `<= 200` total entries, `<= 250 MB` per entry, `<= 500 MB` cumulative uncompressed, `<= 20:1` ratio above `10 MB`, no `..`/absolute entry paths) before and after decompression; add unit & integration tests in `26_whitebox_session_upload_direct.test.js`, `30_whitebox_workbench_validation.test.js`, and `03_ingestion.test.js`.

## 3. CORS Allowlist, Socket.IO Authentication, Security Headers, & Error Hygiene

- [x] 3.1 Add `backend/src/config/cors.js`, configure `helmet`, `trust proxy`, strict CORS allowlist, and production `/api/health` + 5xx error sanitization in `backend/src/app.js`, enforce Socket.IO CORS allowlist + JWT/revocation/suspension handshake auth (`io.use`) in `backend/src/server.js`, and add security headers to `frontend/nginx.conf`; verify with new unit/supertest/socket tests in `backend/tests/34_security_wave2_perimeter.test.js`.

## 4. Rate Limiting & Anti-Lockout DoS

- [ ] 4.1 Add `backend/src/middlewares/rateLimit.js` (`express-rate-limit` with Redis store outside tests and deterministic `ENABLE_RATE_LIMIT_IN_TESTS=1` opt-in for tests), apply global `/api/v1` and strict auth rate limits on `/login`, `/register`, `/resend-verification`, `/forgot-password`, `/reset-password`, and `/guest-session` in `app.js` & `authRoutes.js`, add silent 60s per-email cooldown on `AuthController.forgotPassword`, and update `LoginRateLimiter` + `AuthController.login` to scope failed login lockouts by `(email, clientIp)`; verify with tests in `14_whitebox_security_services.test.js`, `22_whitebox_redis_auth_services.test.js`, `09_business_logic_lifecycle_paket3.test.js`, and `34_security_wave2_perimeter.test.js`.

## 5. End-to-End Regression Verification

- [ ] 5.1 Run full backend (`POLARIS_FAST_STEM_MODE=1 npm test` in `backend/`) and frontend (`npm test && npm run build` in `frontend/`) suites cleanly with zero regressions after all Wave 2 changes.
