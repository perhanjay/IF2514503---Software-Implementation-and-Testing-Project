# OAuth Identity Foundation Specification

## Purpose

Establish a multi-provider database schema, centralized verified welcome-grant helper, and passwordless-account guards so Google OAuth can be added in a subsequent change without another breaking user-table migration or auth-controller rewrite.

## ADDED Requirements

### Requirement: Multi-provider user and external account schema
The Prisma schema SHALL make `User.passwordHash` nullable (`String?`), add `User.emailVerifiedAt` (`DateTime?`), and define an `AuthAccount` (`auth_accounts`) model linked to `User` (`onDelete: Cascade`) with `(provider, providerAccountId)` uniqueness.

#### Scenario: Schema supports both local-password and passwordless OAuth identities
- **WHEN** Prisma client and migrations are applied
- **THEN** a `User` record MAY have `passwordHash = null` alongside one or more `AuthAccount` records, and existing non-guest users retain valid verified timestamps via migration backfill

### Requirement: Passwordless account safety guards in local auth paths
`AuthController.login`, `AuthController.changePassword`, and `AuthController.forgotPassword` SHALL safely handle accounts where `user.passwordHash` is `null` without passing `null` to `bcrypt.compare`.

#### Scenario: Passwordless account attempting password login fails gracefully
- **WHEN** a user whose `passwordHash` is `null` submits `POST /api/v1/auth/login` with an email and password
- **THEN** the system SHALL return HTTP 400 or 401 instructing the user to sign in with their connected provider (or set a password via recovery) without throwing a 500 server error

#### Scenario: Account without local password cannot run current-password verification
- **WHEN** an authenticated user with `passwordHash === null` calls `changePassword` requiring `currentPassword`
- **THEN** the system SHALL reject cleanly with HTTP 400 without crashing `bcrypt.compare`, leaving password-setup flows extensible for future OAuth users

### Requirement: Centralized idempotent welcome-grant initialization
Account creation logic SHALL share a reusable transactional helper that initializes `User`, `Wallet` (`balance: 5`), and a single `+5 WELCOME_GRANT` `TokenTransaction` only once per newly verified permanent user, usable by both email-verified signup and future OAuth signup flows.

#### Scenario: Verified permanent user receives welcome grant exactly once
- **WHEN** a permanent user account is initialized through the shared verified-account creation helper
- **THEN** the database transaction SHALL atomically create `User`, `Wallet` (`balance: 5`), and one `+5 WELCOME_GRANT` `TokenTransaction`
