# API Perimeter and Rate Limiting Specification

## Purpose

Eliminate cross-origin wildcard exposure, unauthenticated WebSocket access, brute-force/account-lockout DoS vectors, missing HTTP security headers, and internal error detail leakage in production.

## ADDED Requirements

### Requirement: Strict CORS origin allowlist and authenticated Socket.IO
Express and `SocketIOServer` SHALL allow cross-origin browser requests only from configured origins (`ALLOWED_ORIGINS`, `CLIENT_URL`, `APP_BASE_URL`, plus localhost `5173`/`5174` when `NODE_ENV !== 'production'`), rejecting unknown origins without wildcard `*` headers, and Socket.IO SHALL authenticate every handshake via JWT (`getJwtSecret()`), rejecting missing, invalid, revoked, or suspended users before accepting `connection`.

#### Scenario: Disallowed browser Origin and unauthenticated Socket.IO connections are blocked
- **WHEN** a browser request carries `Origin: https://evil.example` or a Socket.IO client connects without a valid non-revoked JWT
- **THEN** Express SHALL reject the CORS origin (no `Access-Control-Allow-Origin` for `https://evil.example`) and Socket.IO SHALL reject the handshake with an authentication error

### Requirement: Global API, Auth IP Rate Limiting, and Anti-Lockout DoS Login Guard
The backend SHALL apply `express-rate-limit` on `/api/v1` (global ceiling), strict per-IP limits on `/api/v1/auth/login`, `/register`, `/resend-verification`, `/forgot-password`, `/reset-password`, and `/guest-session`, plus a silent per-email cooldown on `forgot-password`, and `LoginRateLimiter` SHALL scope failed login locks by `(email, clientIp)` when an IP is provided so failed attempts from one IP cannot lock out a victim at another IP.

#### Scenario: Attacker brute-force from IP A does not lock out victim login from IP B
- **WHEN** an attacker submits 5 invalid passwords for `victim@example.com` from IP `203.0.113.10`
- **THEN** subsequent login attempts from IP `203.0.113.10` are locked (`429`), while `victim@example.com` authenticating with the correct password from `198.51.100.20` succeeds (`200`)

### Requirement: Security Headers and Production Error/Health Sanitization
Express SHALL configure `trust proxy` and `helmet` security headers, `frontend/nginx.conf` SHALL include baseline defensive HTTP headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`), `/api/health` SHALL omit raw `err.message` strings in `NODE_ENV=production`, and the global Express error handler SHALL return generic messages for `5xx` errors in `NODE_ENV=production`.

#### Scenario: Production 5xx error and degraded health endpoint do not leak internal error details
- **WHEN** `NODE_ENV` equals `production` and a database/internal exception occurs on `/api/health` or an API route
- **THEN** `/api/health` reports service status `'DISCONNECTED'` without `err.message` and the error handler returns HTTP 500 with generic Indonesian error text
