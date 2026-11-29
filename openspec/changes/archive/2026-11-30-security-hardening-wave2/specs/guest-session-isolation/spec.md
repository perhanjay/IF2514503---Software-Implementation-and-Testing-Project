# Guest Session Isolation Specification

## Purpose

Ensure each public visitor launching an instant guest session receives a dedicated, isolated guest account and wallet instead of sharing a single global `guest@polaris.audio` account across strangers.

## ADDED Requirements

### Requirement: Per-visitor isolated guest account provisioning
`POST /api/v1/auth/guest-session` SHALL create a distinct `User` account with unique email `guest-<uuid>@guest.polaris.audio`, role `AUDIO_ENGINEER`, `3` initial demo tokens (`WELCOME_GRANT`), and a `7d` JWT containing `{ isGuest: true }`, preventing cross-visitor access to sessions, stems, or wallet balances.

#### Scenario: Concurrent or consecutive visitors receive isolated guest accounts
- **WHEN** two requests are made to `POST /api/v1/auth/guest-session`
- **THEN** the system SHALL return distinct `user.id` and `guest-<uuid>@guest.polaris.audio` emails, and sessions created by Guest A SHALL return HTTP 403/404 if requested by Guest B

### Requirement: Reserved guest identity protection across auth flows
Shared helper `isGuestEmail(email)` SHALL match `guest@polaris.audio` and `*@guest.polaris.audio`, blocking self-registration (`409`), email verification issuance, password reset token creation (generic `200` on `forgot-password`), and Google OAuth login (`403`) across both backend and frontend `isGuest` detection.

#### Scenario: Registration with a reserved guest address is rejected
- **WHEN** `POST /api/v1/auth/register` is called with `guest@polaris.audio` or `someone@guest.polaris.audio`
- **THEN** the endpoint SHALL reject the request with HTTP 409 without sending verification emails

### Requirement: Guest session creation rate limit
In non-test environments (or when rate limiting is explicitly enabled), `POST /api/v1/auth/guest-session` SHALL enforce a strict per-IP limit (`5` requests per `15` minutes) returning HTTP `429` with `Retry-After` to prevent unbounded demo-token account creation.

#### Scenario: Excessive guest session requests from one IP are throttled
- **WHEN** a single client IP exceeds the guest-session creation quota
- **THEN** the system SHALL respond with HTTP 429 and not create additional guest user records
