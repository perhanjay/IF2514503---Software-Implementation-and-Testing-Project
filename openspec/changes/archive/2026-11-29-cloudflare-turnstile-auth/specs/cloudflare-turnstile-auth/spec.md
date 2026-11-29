# Cloudflare Turnstile Authentication Protection Specification

## Purpose

Protect Polaris Audio's form-driven authentication endpoints (`register`, `resend-verification`, `forgot-password`, `login`) against automated abuse using env-driven Cloudflare Turnstile verification and explicit light-theme widgets without breaking unconfigured local/test runs or instant guest access.

## ADDED Requirements

### Requirement: Turnstile provider discovery and partial-configuration fail-closed
`GET /api/v1/auth/providers` SHALL extend its response with `{ turnstileEnabled, turnstileSiteKey }`, reporting `turnstileEnabled: true` only when both `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` are configured, and protected endpoints SHALL return HTTP 503 if only one key is set.

#### Scenario: Providers endpoint reports active Turnstile configuration
- **WHEN** both `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` are configured and a client calls `GET /api/v1/auth/providers`
- **THEN** the system SHALL return HTTP 200 containing `{ googleEnabled, turnstileEnabled: true, turnstileSiteKey }` without exposing `TURNSTILE_SECRET_KEY`

#### Scenario: Providers endpoint disables Turnstile cleanly when unconfigured
- **WHEN** both `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` are empty
- **THEN** `GET /api/v1/auth/providers` SHALL return HTTP 200 with `{ turnstileEnabled: false, turnstileSiteKey: null }` and protected auth endpoints SHALL bypass Turnstile verification

#### Scenario: Partial Turnstile configuration fails closed
- **WHEN** only one of `TURNSTILE_SITE_KEY` or `TURNSTILE_SECRET_KEY` is set and a client submits a protected auth request
- **THEN** the system SHALL reject the request with HTTP 503 before executing controller business logic

### Requirement: Conditional enforcement across interactive auth endpoints
When Turnstile is enabled, `POST /api/v1/auth/register`, `POST /api/v1/auth/resend-verification`, `POST /api/v1/auth/forgot-password`, and `POST /api/v1/auth/login` SHALL require a valid non-empty `turnstileToken` before running credential, database, or email dispatch logic.

#### Scenario: Missing Turnstile token rejected when enabled
- **WHEN** Turnstile is enabled and a client submits `/register`, `/resend-verification`, `/forgot-password`, or `/login` without `turnstileToken`
- **THEN** the system SHALL reject the request with HTTP 400 and SHALL NOT send verification/reset emails or query password credentials

### Requirement: Server-side Cloudflare siteverify validation and fail-closed outage handling
When Turnstile is enabled, the backend SHALL verify `turnstileToken` via `POST https://challenges.cloudflare.com/turnstile/v0/siteverify` using `TURNSTILE_SECRET_KEY`, rejecting failed challenges with HTTP 403 and returning HTTP 503 when Cloudflare verification times out or errors upstream.

#### Scenario: Valid token passes Cloudflare verification
- **WHEN** `siteverify` returns `{ success: true }` matching the expected action (when provided)
- **THEN** the middleware SHALL allow the auth handler to proceed normally

#### Scenario: Invalid or expired token rejected
- **WHEN** `siteverify` returns `{ success: false }` (such as `invalid-input-response` or `timeout-or-duplicate`)
- **THEN** the system SHALL reject the request with HTTP 403 without creating users, issuing JWTs, or dispatching emails

#### Scenario: Upstream siteverify timeout or outage fails closed
- **WHEN** Cloudflare `siteverify` fails due to network error, timeout, or non-OK upstream response while Turnstile is enabled
- **THEN** the system SHALL return HTTP 503 without allowing unverified form submissions through

### Requirement: Action binding against cross-endpoint token replay
The backend SHALL verify `payload.action` matches the endpoint's bound action (`register`, `resend_verification`, `forgot_password`, or `login`) for real secret keys, rejecting mismatched or omitted actions with HTTP 403 while permitting omitted `action` for Cloudflare's official dummy test secret.

#### Scenario: Token issued for another auth action is rejected
- **WHEN** a token verified by `siteverify` carries a mismatched `action` or omits `action` under a non-dummy secret key
- **THEN** the system SHALL reject the request with HTTP 403

### Requirement: Non-interference with Google OAuth and guest demo bootstrap
Enabling Turnstile SHALL NOT block `GET /api/v1/auth/google`, `GET /api/v1/auth/google/callback`, `POST /api/v1/auth/google/exchange`, or `POST /api/v1/auth/guest-session`.

#### Scenario: Guest session and Google OAuth work without Turnstile tokens
- **WHEN** Turnstile is enabled and a client calls `POST /api/v1/auth/guest-session` or completes Google OAuth PKCE flow
- **THEN** the endpoints SHALL succeed without requiring a `turnstileToken`

### Requirement: Explicit light-theme Turnstile widget UX and single-use reset lifecycle
When `turnstileEnabled` is `true`, `LoginView.vue`, `RegisterView.vue` (registration and resend-verification forms), and `ForgotPasswordModal.vue` SHALL render a visible light-theme Turnstile widget above submission, attach `turnstileToken`, and reset the widget after every submission attempt.

#### Scenario: Auth forms disable submit until solved and reset widget after submission
- **WHEN** `turnstileEnabled` is `true` on `/login`, `/register`, or inside `ForgotPasswordModal.vue`
- **THEN** the UI SHALL render the explicit Turnstile widget (`appearance: 'always'`, `theme: 'light'`, `size: 'flexible'`), submit `{ ..., turnstileToken }` once solved, and call `reset` on the widget after completion or API error
