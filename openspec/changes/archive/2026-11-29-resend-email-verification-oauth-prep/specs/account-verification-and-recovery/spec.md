# Account Verification and Recovery Specification

## Purpose

Enforce email verification before permanent account activation and welcome-token issuance while preserving the 3-token Guest demo, and move password-recovery token delivery from HTTP JSON responses to email delivery with single-use anti-replay protection.

## ADDED Requirements

### Requirement: Verify-before-login pending registration (Option 1)
`POST /api/v1/auth/register` SHALL validate input fields and email uniqueness against persisted users, store a pending registration payload (name, normalized email, bcrypt password hash) keyed by a SHA-256 hash of a random verification token with a 60-minute TTL, dispatch a verification link via `EmailDeliveryService`, and defer PostgreSQL `User`, `Wallet`, `WELCOME_GRANT`, and JWT creation until verification succeeds.

#### Scenario: Valid registration creates pending state without immediate tokens or JWT
- **WHEN** a user submits valid name, email, and password to `POST /api/v1/auth/register` for an unregistered email
- **THEN** the system SHALL return HTTP 202 with `requiresVerification: true` and the normalized email, SHALL NOT insert a `User` or `Wallet` row in PostgreSQL, SHALL NOT return a JWT, and SHALL dispatch one verification email via `EmailDeliveryService`

#### Scenario: Duplicate email rejected before pending creation
- **WHEN** a registration request uses an email that already exists in the `users` table
- **THEN** the system SHALL reject the request with HTTP 409 and SHALL NOT overwrite existing account data or dispatch a verification email

#### Scenario: Invalid registration payload rejected without side effects
- **WHEN** a registration request fails field validation (empty/HTML name, invalid email, weak password, length limit)
- **THEN** the system SHALL reject with HTTP 400 and SHALL NOT persist pending state or dispatch an email

### Requirement: Atomic email verification and welcome token issuance
`POST /api/v1/auth/verify-email` SHALL atomically claim a valid verification token (`GETDEL` semantics in Redis or synchronous single-claim in memory fallback), create the verified `User` (`emailVerifiedAt` populated), initialize `Wallet` with `balance: 5` and a `+5 WELCOME_GRANT` `TokenTransaction` inside a single PostgreSQL transaction, and return a signed JWT for immediate authenticated access.

#### Scenario: Valid verification link activates account and grants 5 welcome tokens
- **WHEN** a client submits an unexpired, unconsumed verification token to `POST /api/v1/auth/verify-email`
- **THEN** the system SHALL return HTTP 200 with a valid JWT, user profile (`emailVerified: true`), and wallet (`balance: 5`), and persist `User`, `Wallet`, and `+5 WELCOME_GRANT` atomically

#### Scenario: Verification token cannot be replayed or used after expiry
- **WHEN** an already-consumed, malformed, or expired (>60 minutes) verification token is submitted to `POST /api/v1/auth/verify-email`
- **THEN** the system SHALL reject the request with HTTP 400 and SHALL NOT create duplicate users or grant duplicate welcome tokens

#### Scenario: Concurrent verification requests yield at most one winner
- **WHEN** two concurrent requests submit the same valid verification token simultaneously
- **THEN** at most one request SHALL claim the token and create the account, while the second request SHALL be rejected with HTTP 400 or 409

#### Scenario: Database transaction failure rolls back cleanly
- **WHEN** PostgreSQL user/wallet/ledger persistence fails inside the verification transaction
- **THEN** no partial `User`, `Wallet`, or `TokenTransaction` row SHALL remain persisted

### Requirement: Verification email resend with anti-abuse cooldown
`POST /api/v1/auth/resend-verification` SHALL rotate/reissue a verification token for an active pending signup while enforcing a per-email resend cooldown and generic responses that avoid exposing account existence unnecessarily.

#### Scenario: Resend succeeds after cooldown for pending registration
- **WHEN** a user with an active pending registration requests `POST /api/v1/auth/resend-verification` after the cooldown window elapses
- **THEN** the system SHALL issue a fresh verification token (invalidating the prior token) and dispatch a new verification email via `EmailDeliveryService`

#### Scenario: Rapid repeated resend is rate-limited
- **WHEN** a client sends `POST /api/v1/auth/resend-verification` again before the cooldown expires
- **THEN** the system SHALL reject with HTTP 429 and SHALL NOT dispatch a duplicate email

### Requirement: Guest demo isolation
`POST /api/v1/auth/guest-session` SHALL continue provisioning the shared `guest@polaris.audio` demo session (`balance: 3`, `isGuest: true`) independently of permanent email verification.

#### Scenario: Guest session remains available without registration
- **WHEN** a visitor activates `POST /api/v1/auth/guest-session`
- **THEN** the system SHALL return a guest JWT and shared guest wallet (`balance: 3`) without requiring email verification

### Requirement: Email-delivered password recovery without token leakage
`POST /api/v1/auth/forgot-password` SHALL generate a 60-minute single-use reset token via `PasswordResetService`, dispatch the reset link through `EmailDeliveryService`, and SHALL NOT include raw `resetToken` in any HTTP JSON response body.

#### Scenario: Forgot password dispatches email without returning resetToken
- **WHEN** an active registered non-guest user requests `POST /api/v1/auth/forgot-password`
- **THEN** the system SHALL respond HTTP 200 with a generic confirmation message, SHALL omit `resetToken` from the JSON response, and SHALL dispatch the reset link via `EmailDeliveryService`

#### Scenario: Unknown email or guest account avoids enumeration and sends no email
- **WHEN** `POST /api/v1/auth/forgot-password` is called with an unregistered email or `guest@polaris.audio`
- **THEN** the system SHALL return the same generic HTTP 200 message without exposing account existence or sending an email

### Requirement: Frontend verification and recovery UX
The frontend SHALL guide newly registered users from `RegisterView.vue` to an inbox-check & resend state, provide `/verify-email` (`VerifyEmailView.vue`) to consume the verification token and redirect into `/dashboard` with `authStore.setAuth`, and update `ForgotPasswordModal.vue` for email-link recovery without relying on returned `resetToken` fields.

#### Scenario: Successful registration displays check-inbox screen with resend button
- **WHEN** a user submits `RegisterView.vue` and receives HTTP 202 `requiresVerification: true`
- **THEN** `RegisterView.vue` SHALL display the target email, instructions to verify within 60 minutes, and a cooldown-aware "Kirim Ulang Email Verifikasi" action

#### Scenario: Opening verification link activates session and enters Studio Workspace
- **WHEN** a user opens `/verify-email?token=<valid_token>`
- **THEN** `VerifyEmailView.vue` SHALL call `POST /api/v1/auth/verify-email`, store the returned JWT and `5`-token balance in `useAuthStore`, and navigate to `/dashboard`
