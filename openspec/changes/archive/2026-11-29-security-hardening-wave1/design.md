# Design

## Context

Confirmed audit findings on `master` (`8110bbd`) show that `PaymentController.handleWebhook` allows unauthenticated settlement when `signature_key` or `gross_amount` is omitted, settles `'pending'` payloads with `fraud_status === 'accept'`, relies on a hardcoded demo fallback key, checks `order.status === 'PAID'` outside `prisma.$transaction`, and is paired with a legacy UI button in `BillingView.vue` calling `/payments/webhook` directly without a signature. Meanwhile, `backend/.env` is not excluded in `.dockerignore`, and `WalletService.claimDailyTokens` performs its 24-hour duplicate check outside `prisma.$transaction`. Importantly, the project intentionally runs Midtrans Sandbox (`MIDTRANS_IS_PRODUCTION=false`) even in production deployments. See `proposal.md` for scope.

## Goals / Non-Goals

**Goals:**
- Require cryptographic SHA-512 `signature_key` verification (`crypto.timingSafeEqual`), strict `gross_amount` + settlement status predicates, and atomic `updateMany` idempotency on Midtrans webhooks while supporting Sandbox mode (`MIDTRANS_IS_PRODUCTION=false`) in production.
- Replace the unauthenticated client `/payments/webhook` simulation bypass in `BillingView.vue` / `TokenPackageSelector.vue` with Midtrans Sandbox `redirectUrl` checkout and `GET /api/v1/payments/orders/:id/status` polling/status check.
- Guarantee concurrent `POST /api/v1/wallet/claim-daily` requests serialize atomically inside `prisma.$transaction` with zero schema migration.
- Exclude `.env` secret files from Docker build contexts via root `.dockerignore`.

**Non-Goals:**
- Enabling Midtrans Production payments (`MIDTRANS_IS_PRODUCTION=true` remains operator-configured; Sandbox mode stays valid in `NODE_ENV=production`).
- Adding Wave 2 hardening (`express-rate-limit`, `helmet`, CORS/Socket.IO allowlists, `AdmZip` limits, shared guest isolation, S3 cleanup scheduler).

## Decisions

1. **Mandatory Webhook Verification + Explicit Production Server-Key Guard (`midtrans.js` & `paymentController.js`)**
   - *Rationale:* Always require `order_id`, `status_code`, `gross_amount`, and `signature_key` on `/webhook`. Compare hex SHA-512 buffers after fixed-length hex format validation (`Buffer.from(sig, 'hex')` or UTF-8 length check) using `crypto.timingSafeEqual`. Keep Sandbox mode (`MIDTRANS_IS_PRODUCTION=false`) allowed when `NODE_ENV=production`, while failing closed (`503`) if `NODE_ENV=production` has an empty or known placeholder (`SB-Mid-server-DemoPolarisAudioKey123`) `MIDTRANS_SERVER_KEY`. Non-production dev/tests may use `process.env.MIDTRANS_SERVER_KEY || 'SB-Mid-server-DemoPolarisAudioKey123'` for hermetic integration suites.
   - *Alternative considered:* Allowing unsigned webhooks in sandbox mode — rejected because the application intentionally uses Sandbox even in production, making unsigned webhook acceptance an immediate production bypass.

2. **Conditional Atomic Order Claim inside `prisma.$transaction`**
   - *Rationale:* Replace pre-transaction `if (order.status === 'PAID')` + unconditional `tx.tokenOrder.update` with `const claimed = await tx.tokenOrder.updateMany({ where: { id: order.id, status: 'PENDING' }, data: { status: 'PAID', ... } })` inside `prisma.$transaction`. Only when `claimed.count === 1` does the transaction credit the wallet and create the `TOPUP` ledger row. If `claimed.count === 0`, return HTTP 200 idempotently (`Order sudah diproses sebelumnya`).
   - *Alternative considered:* `SELECT ... FOR UPDATE` raw SQL lock — `updateMany` with `status: 'PENDING'` predicate is pure Prisma ORM, works cleanly with existing Prisma transaction mocks, and prevents double-credit atomically.

3. **Real Midtrans Sandbox UI Flow (`redirectUrl` + Polling `GET /orders/:id/status`)**
   - *Rationale:* Removing `handleSimulatePayment`'s unsigned POST to `/payments/webhook` closes the public webhook bypass cleanly without introducing a client-callable free-token API. Updating `TokenPackageSelector.vue` and `BillingView.vue` to render the Midtrans Snap Sandbox payment link (`activeOrder.redirectUrl`, plus status indicator & periodic polling/manual refresh via `GET /api/v1/payments/orders/:id/status`) lets users pay through Midtrans Sandbox / Midtrans Simulator legitimately in both staging and production. In `NODE_ENV === 'production'`, `checkout` also refuses to emit synthetic `DEMO-SNAP-TOKEN-...` fallbacks if `snap.createTransaction` fails due to missing credentials.
   - *Alternative considered:* Adding an unauthenticated or production-active `/simulate-settle` button — rejected because users in production could mint unlimited free tokens.

4. **Per-User `pg_advisory_xact_lock` inside `WalletService.claimDailyTokens` Transaction**
   - *Rationale:* Moving `findFirst` and wallet/ledger mutations into a single `prisma.$transaction` preceded by `await tx.$executeRaw` acquiring `pg_advisory_xact_lock(hashtext('daily_claim:' || ${userId}))` guarantees mutual exclusion per user across concurrent requests without adding database columns or migrations. White-box mocks remain lightweight by falling back gracefully if `$executeRaw` is absent in unit stubs.
   - *Alternative considered:* Adding a `claimDateKey` unique column — requires a Prisma migration and changes schema layout.

5. **Strict `.dockerignore` Secret Exclusions**
   - *Rationale:* Add `.env`, `.env.*`, `**/.env`, `**/.env.*`, and `!.env.example` / `!**/.env.example` to `.dockerignore` so root `.env` and `backend/.env` are excluded from Docker build contexts while preserving `.env.example`.

## Risks / Trade-offs

- **Local Sandbox webhook testing requires reachable callback URL:** Without the fake UI `/webhook` button, local testing against Midtrans Sandbox requires exposing localhost (`ngrok` / Cloudflare Tunnel) or sending a signed webhook payload via script/test → Mitigation: document signed local webhook curl helper and Midtrans Sandbox Simulator flow clearly for local developers.
- **Breaking existing un-signed test fixtures:** `backend/tests/02_wallet.test.js`, `backend/tests/17_whitebox_payment_controller.test.js`, `backend/tests/18_whitebox_wallet_service.test.js`, and `frontend/tests/criticalViews.test.mjs` currently exercise unsigned webhook payloads or the old `simulate-payment` flow → Mitigation: explicitly schedule updating those fixtures to valid SHA-512 signed payloads and the new `redirectUrl`/status-polling contract alongside new security regression tests.
