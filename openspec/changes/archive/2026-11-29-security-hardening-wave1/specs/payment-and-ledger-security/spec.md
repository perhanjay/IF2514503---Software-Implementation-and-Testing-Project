# Payment and Ledger Security Specification

## Purpose

Harden Midtrans payment webhook authentication, settlement eligibility, and atomic transaction idempotency while operating Midtrans Sandbox reliably across environments, and eliminate concurrency double-credit races in daily token claims.

## ADDED Requirements

### Requirement: Mandatory constant-time Midtrans webhook authentication
`POST /api/v1/payments/webhook` and `POST /api/v1/wallet/webhook` SHALL require non-empty `order_id`, `status_code`, `gross_amount`, and `signature_key`, verify SHA-512 signatures using `crypto.timingSafeEqual` against the configured `MIDTRANS_SERVER_KEY`, and reject empty or placeholder keys in `NODE_ENV=production` with HTTP 503 while supporting `MIDTRANS_IS_PRODUCTION=false`.

#### Scenario: Missing or invalid signature is rejected
- **WHEN** a webhook arrives without `signature_key` or with a forged signature
- **THEN** the system SHALL return HTTP 400 or 401 without modifying order status, wallet balance, or token ledger

#### Scenario: Missing or placeholder server key fails closed in production
- **WHEN** `NODE_ENV` equals `production` and `MIDTRANS_SERVER_KEY` is empty or the hardcoded demo placeholder
- **THEN** webhook verification and checkout creation SHALL fail closed with HTTP 503 even when `MIDTRANS_IS_PRODUCTION` is `false`

### Requirement: Strict settlement predicate and gross_amount verification
Webhook settlement SHALL proceed only when rounded numeric `gross_amount` matches `order.priceIdr` and either `transaction_status === 'settlement'` or (`transaction_status === 'capture'` and `!fraud_status || fraud_status === 'accept'`), never settling `'pending'`, `'deny'`, or `'challenge'` payloads.

#### Scenario: Pending transaction with fraud_status accept does not settle
- **WHEN** a signed webhook has `transaction_status: 'pending'` and `fraud_status: 'accept'`
- **THEN** the system SHALL record status acknowledgement without marking the order `PAID` or crediting tokens

#### Scenario: Missing or tampered gross_amount rejected
- **WHEN** a webhook omits `gross_amount` or sends an amount differing from `order.priceIdr`
- **THEN** the system SHALL return HTTP 400 without crediting tokens

### Requirement: Atomic single-settlement webhook idempotency
Inside `prisma.$transaction`, the system SHALL claim pending orders conditionally via `tokenOrder.updateMany` (`where: { id, status: 'PENDING' }`) and credit the wallet and `TOPUP` ledger only when `count === 1`, returning idempotent HTTP 200 when `count === 0`.

#### Scenario: Concurrent webhooks settle an order exactly once
- **WHEN** two identical valid settlement webhooks arrive concurrently for the same `PENDING` order
- **THEN** only one transaction SHALL update status to `PAID` and increment `Wallet.balance`, while the second returns HTTP 200 idempotently with zero duplicate credit

### Requirement: Midtrans Sandbox checkout link and status polling UI
`TokenPackageSelector.vue` and `BillingView.vue` SHALL guide users to complete payment via `activeOrder.redirectUrl` (Midtrans Sandbox Snap) and check settlement via `GET /api/v1/payments/orders/:id/status`, removing the unauthenticated client-side `/payments/webhook` simulation bypass.

#### Scenario: Active checkout renders Midtrans Sandbox link and status refresh
- **WHEN** `POST /api/v1/payments/checkout` returns an `activeOrder` with `redirectUrl`
- **THEN** the billing UI SHALL display a link/CTA to `redirectUrl` and poll or refresh `GET /api/v1/payments/orders/:id/status` to reflect `PAID` balance updates

### Requirement: Serialized atomic 24-hour daily token claim
`WalletService.claimDailyTokens` SHALL execute the 24-hour claim check and credit operation inside a single `prisma.$transaction` serialized by a per-user `pg_advisory_xact_lock`, preventing concurrent requests from crediting duplicate daily grants.

#### Scenario: Concurrent daily claim requests succeed at most once per 24 hours
- **WHEN** two concurrent `POST /api/v1/wallet/claim-daily` requests are submitted by the same user within 24 hours
- **THEN** at most one transaction SHALL credit `+2 WELCOME_GRANT` tokens and the second SHALL reject with the existing already-claimed error
