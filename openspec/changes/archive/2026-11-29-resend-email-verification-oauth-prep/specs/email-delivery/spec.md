# Email Delivery Specification

## Purpose

Provide a decoupled transactional email delivery abstraction so Polaris Audio can send verification and password-recovery links through Resend in configured environments while capturing dispatched emails deterministically in automated test environments without invoking external mail providers.

## ADDED Requirements

### Requirement: Transactional email provider abstraction
The system SHALL expose an `EmailDeliveryService` interface for dispatching transactional authentication emails (account verification and password recovery) with a configured sender address, recipient address, subject, and rendered HTML/text body containing a frontend action URL.

#### Scenario: Dispatch email through Resend when configured
- **WHEN** `RESEND_API_KEY` is configured outside isolated test capture mode and an authentication flow dispatches a verification or password-recovery email
- **THEN** `EmailDeliveryService` SHALL invoke the Resend SDK/API with the configured `RESEND_FROM_EMAIL`, target recipient, and action link, and fail with a logged error if Resend rejects delivery

#### Scenario: Reject unconfigured delivery outside test capture mode
- **WHEN** the application attempts to send a transactional email in production without `RESEND_API_KEY` configured
- **THEN** `EmailDeliveryService` SHALL fail closed with a configuration error rather than silently succeeding or returning secrets in HTTP responses

### Requirement: Test-only email capture adapter
When running in test capture mode, `EmailDeliveryService` SHALL record outgoing email payloads (recipient, type, subject, raw token or action URL, timestamp) in an in-memory outbox accessible to automated tests instead of performing live Resend network calls.

#### Scenario: Capture verification and reset tokens in test mode
- **WHEN** an automated test triggers `POST /api/v1/auth/register`, `POST /api/v1/auth/resend-verification`, or `POST /api/v1/auth/forgot-password` under the test capture adapter
- **THEN** `EmailDeliveryService` SHALL store the dispatched message and extracted token in the test outbox so tests can inspect and assert delivery without external network dependencies

#### Scenario: Clear captured outbox state between tests
- **WHEN** a test invokes the test-only outbox clear helper
- **THEN** all previously captured messages SHALL be removed so subsequent tests observe isolated email state
