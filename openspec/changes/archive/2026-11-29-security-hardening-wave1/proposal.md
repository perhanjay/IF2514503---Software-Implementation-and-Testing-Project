# Proposal

## Why

Security audit verification against `master` confirmed two Critical vulnerabilities (an unauthenticated Midtrans webhook bypass in `PaymentController.handleWebhook` and `.env` leakage risk into Docker build context) and a High concurrency race in `WalletService.claimDailyTokens` that can grant duplicate daily tokens. Fixing this Wave 1 set eliminates unauthenticated payment forgery, secret exposure in images, and ledger double-crediting while keeping Midtrans Sandbox operational in both staging and production deployments.

## What Changes

- **BREAKING** Enforce strict Midtrans webhook verification on `POST /api/v1/payments/webhook` and `POST /api/v1/wallet/webhook`:
  - Require non-empty `order_id`, `status_code`, `gross_amount`, and `signature_key` on every webhook request.
  - Validate SHA-512 `signature_key` in constant time using `crypto.timingSafeEqual` and reject missing `MIDTRANS_SERVER_KEY` or placeholder demo keys when `NODE_ENV === 'production'` (while continuing to allow `MIDTRANS_IS_PRODUCTION=false` Sandbox mode in production).
  - Fix settlement predicate to credit only when `transaction_status === 'settlement'` or `transaction_status === 'capture'` (with `!fraud_status || fraud_status === 'accept'`), rejecting `'pending'`/`'deny'`/`'challenge'`.
  - Enforce atomic idempotency inside `prisma.$transaction` using conditional `updateMany` (`where: { id, status: 'PENDING' }`) before crediting tokens.
- Update `BillingView.vue` and `TokenPackageSelector.vue` for real Midtrans Sandbox checkout & polling (`redirectUrl` payment link + `GET /api/v1/payments/orders/:id/status` status refresh/polling), removing the client-side unsigned `/payments/webhook` simulation bypass and updating payment/billing test fixtures accordingly.
- Make `WalletService.claimDailyTokens` atomic inside `prisma.$transaction` using a per-user PostgreSQL advisory transaction lock (`pg_advisory_xact_lock`) so concurrent `POST /api/v1/wallet/claim-daily` requests serialize cleanly and cannot issue duplicate 24-hour grants.
- Exclude `.env` and `**/.env` (keeping `.env.example` intact if needed) in root `.dockerignore` so local/server `.env` files are never copied into Docker image layers during `COPY backend/ ./backend/`.

## Capabilities

### New Capabilities
- `payment-and-ledger-security`: Strict cryptographic Midtrans webhook verification (`timingSafeEqual`, payload integrity, atomic single-settlement transaction), real Midtrans Sandbox `redirectUrl` + order-status polling UI flow, and serialized atomic 24-hour daily token claim locking.
- `container-build-hygiene`: Docker build context exclusion of `.env` secret files across repository root and service subdirectories.

### Modified Capabilities
- None (no existing main spec under `openspec/specs/` covers Midtrans webhooks, daily token claims, or Docker build context).

## Impact

- **Backend (`backend/`):** `src/config/midtrans.js`, `src/controllers/paymentController.js`, `src/services/walletService.js`, `tests/02_wallet.test.js`, `tests/07_security_idor_paket1.test.js`, `tests/09_business_logic_lifecycle_paket3.test.js`, `tests/17_whitebox_payment_controller.test.js`, `tests/18_whitebox_wallet_service.test.js`, plus new concurrency & hardening tests.
- **Frontend (`frontend/`):** `src/views/BillingView.vue`, `src/components/billing/TokenPackageSelector.vue`, `tests/criticalViews.test.mjs`.
- **Infra / Build:** Root `.dockerignore`, `docker-compose.yml` (remove hardcoded default fallback or document sandbox key requirement cleanly). No Prisma schema migration required.
