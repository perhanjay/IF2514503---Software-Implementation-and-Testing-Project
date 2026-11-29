# Google OAuth Authentication Specification

## Purpose

Enable passwordless Google OAuth 2.0 Authorization Code + PKCE sign-up and sign-in built on the existing `AuthAccount` identity model and single-use welcome-grant transaction helper, without exposing raw JWTs in redirect URLs.

## ADDED Requirements

### Requirement: Provider availability discovery and fail-closed configuration
`GET /api/v1/auth/providers` SHALL report public OAuth provider availability (`{ googleEnabled }`), and `GET /api/v1/auth/google` SHALL fail closed with HTTP 503 when required Google OAuth credentials (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`) are not configured.

#### Scenario: Providers endpoint reflects configured Google credentials
- **WHEN** a client requests `GET /api/v1/auth/providers`
- **THEN** the system SHALL return HTTP 200 with `{ googleEnabled: true }` when all required Google OAuth environment variables are set, or `{ googleEnabled: false }` otherwise

#### Scenario: OAuth initiation fails closed when unconfigured
- **WHEN** a client navigates to `GET /api/v1/auth/google` while Google OAuth environment variables are missing
- **THEN** the system SHALL return HTTP 503 without redirecting to an incomplete Google authorization URL

### Requirement: PKCE authorization initiation with single-use CSRF state
`GET /api/v1/auth/google` SHALL generate a cryptographically random `state` token and PKCE S256 `code_verifier`, persist their SHA-256-keyed session for 10 minutes in Redis with memory fallback, and redirect HTTP 302 to Google's OAuth 2.0 consent screen.

#### Scenario: Configured Google OAuth redirects with state and S256 PKCE challenge
- **WHEN** a client calls `GET /api/v1/auth/google` with Google OAuth configured
- **THEN** the system SHALL store single-use state and `code_verifier` with a 10-minute TTL and respond HTTP 302 to Google's OAuth authorization endpoint containing `client_id`, `redirect_uri`, `scope`, `state`, `code_challenge`, and `code_challenge_method=S256`

### Requirement: OAuth callback validation, OIDC ID token verification, and opaque handoff
`GET /api/v1/auth/google/callback` SHALL atomically claim the `state` token (`GETDEL`), exchange the authorization `code` + `code_verifier`, verify the Google OIDC ID token (`aud`, `iss`, `sub`, `email`, `email_verified === true`), and redirect to `${APP_BASE_URL}/auth/google/callback?code=<opaque_code>` with a 2-minute single-use code instead of placing a JWT in query parameters.

#### Scenario: Invalid, expired, or replayed state is rejected safely
- **WHEN** `GET /api/v1/auth/google/callback` receives a missing, unknown, expired, or already-claimed `state` or an OAuth `error` query parameter
- **THEN** the system SHALL redirect cleanly to `${APP_BASE_URL}/login?oauthError=...` without exchanging tokens or issuing an exchange code

#### Scenario: Unverified Google email or reserved guest address is rejected
- **WHEN** Google's verified ID token reports `email_verified !== true` or `email` equals `guest@polaris.audio`
- **THEN** the system SHALL NOT create or link an account and SHALL redirect to `${APP_BASE_URL}/login?oauthError=unverified_email`

### Requirement: Account creation, verified email auto-linking, and suspension guard
During `GET /api/v1/auth/google/callback`, existing `(google, sub)` accounts SHALL log in without extra welcome grants, existing `User` rows matching verified email SHALL auto-link a new `AuthAccount` record, brand-new users SHALL be provisioned via `createVerifiedUserWithWelcomeGrant` (`passwordHash: null`, `5` tokens), and `SUSPENDED` users SHALL be rejected.

#### Scenario: First-time Google sign-up provisions verified user with 5 tokens
- **WHEN** a verified Google user without an existing `User` or `AuthAccount` completes OAuth callback
- **THEN** the system SHALL create `User` (`passwordHash: null`, `emailVerifiedAt` populated), `Wallet` (`balance: 5`), `+5 WELCOME_GRANT`, and `AuthAccount` (`provider: 'google'`) atomically inside one PostgreSQL transaction

#### Scenario: Existing local account auto-links on verified Google email
- **WHEN** a user registered via email/password signs in with Google using the same verified email address
- **THEN** the system SHALL link a new `AuthAccount` (`provider: 'google'`) to that existing `User` inside a transaction without resetting their existing `passwordHash` or issuing duplicate welcome tokens

#### Scenario: Suspended user blocked at OAuth callback and exchange
- **WHEN** a resolved `User` has `status === 'SUSPENDED'`
- **THEN** the system SHALL NOT issue a handoff code or JWT and SHALL redirect to `${APP_BASE_URL}/login?oauthError=suspended`

### Requirement: Atomic one-time opaque code exchange
`POST /api/v1/auth/google/exchange` SHALL atomically claim the 2-minute handoff `code` (`GETDEL` semantics) and return HTTP 200 with signed Polaris JWT, serialized `user` (`hasPassword`, `emailVerified`, `role`), and `wallet` balance matching `/login` and `/verify-email`.

#### Scenario: Valid handoff code issues Polaris JWT once
- **WHEN** `GoogleCallbackView.vue` submits a valid unexpired `code` to `POST /api/v1/auth/google/exchange`
- **THEN** the system SHALL return HTTP 200 with `{ token, user, wallet }`, and a second submission of the same `code` SHALL be rejected with HTTP 400

### Requirement: Frontend Google Sign-In and Callback UX
`LoginView.vue` and `RegisterView.vue` SHALL display a Google sign-in/sign-up button when `GET /api/v1/auth/providers` reports `googleEnabled: true` plus `?oauthError=` banners on `/login`, and `/auth/google/callback` (`GoogleCallbackView.vue`) SHALL exchange `?code=` and redirect into `authStore.setAuth` + `/dashboard` (or `/admin/users` for admins).

#### Scenario: Frontend completes Google callback and handles provider errors
- **WHEN** a user lands on `/auth/google/callback?code=<valid_code>`
- **THEN** `GoogleCallbackView.vue` SHALL call `POST /api/v1/auth/google/exchange`, persist session via `authStore.setAuth`, and navigate to `/dashboard` (or `/admin/users` if `ADMIN`), while invalid/missing codes render an actionable error state linking back to `/login`
