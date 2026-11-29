# Tasks

## 1. Container Build Secret Hygiene

- [x] 1.1 Update root `.dockerignore` to exclude `.env`, `.env.*`, `**/.env`, and `**/.env.*` while preserving `!.env.example` and `!**/.env.example`; verify with `docker build --no-cache` or build-context inspection that `backend/.env` and root `.env` are excluded from the backend Docker context.

## 2. Midtrans Sandbox & Webhook Security Hardening

- [ ] 2.1 Harden `backend/src/config/midtrans.js` and `PaymentController` (`checkout` + `handleWebhook`) in `backend/src/controllers/paymentController.js`: reject empty/placeholder `MIDTRANS_SERVER_KEY` with HTTP 503 when `NODE_ENV === 'production'` (keeping `MIDTRANS_IS_PRODUCTION=false` Sandbox supported), require `order_id`, `status_code`, `gross_amount`, and `signature_key`, validate SHA-512 signature using `crypto.timingSafeEqual`, enforce `gross_amount` equality, settle only on `settlement` or `capture` (`!fraud_status || fraud_status === 'accept'`), and atomically claim `PENDING` orders via conditional `updateMany` inside `prisma.$transaction`; verify with unit and supertest integration tests in `backend/tests/17_whitebox_payment_controller.test.js`, `backend/tests/02_wallet.test.js`, and `backend/tests/07_security_idor_paket1.test.js` (including concurrent webhook settlement and forged/missing signature cases).

## 3. Atomic Daily Token Claim Locking

- [ ] 3.1 Move `WalletService.claimDailyTokens` in `backend/src/services/walletService.js` inside a single `prisma.$transaction` protected by a per-user `pg_advisory_xact_lock` before checking the 24-hour window and crediting tokens; update and expand concurrency + boundary tests in `backend/tests/18_whitebox_wallet_service.test.js` and `backend/tests/02_wallet.test.js` to verify parallel `POST /api/v1/wallet/claim-daily` requests succeed at most once per 24 hours.

## 4. Midtrans Sandbox Billing UI Flow

- [ ] 4.1 Update `frontend/src/components/billing/TokenPackageSelector.vue` and `frontend/src/views/BillingView.vue` to render the Midtrans Sandbox checkout link (`activeOrder.redirectUrl`) and check/poll `GET /api/v1/payments/orders/:id/status` until settled, removing the unauthenticated client-side `/payments/webhook` simulation bypass; update `frontend/tests/criticalViews.test.mjs` and verify `npm test && npm run build` in `frontend/`.

## 5. End-to-End Regression Verification

- [ ] 5.1 Run full backend (`POLARIS_FAST_STEM_MODE=1 npm test` in `backend/`) and frontend (`npm test && npm run build` in `frontend/`) suites cleanly with zero regressions after all changes.
