# Design

## Context

`resend-email-verification-oauth-prep` already added `User.passwordHash` (`String?`), `User.emailVerifiedAt`, the `AuthAccount` model (`@@unique([provider, providerAccountId])`), [`createVerifiedUserWithWelcomeGrant`](file:///home/perhanjay/Documents/Koolyeah/Semester%205/IPPL%20%7C%20Implementasi%20Perancangan%20Perangkat%20Lunak/IF2514503%20-%20Software Implementation%20and%20Testing%20Project/backend/src/services/verifiedUserService.js), null-password guards in [`AuthController`](file:///home/perhanjay/Documents/Koolyeah/Semester%205/IPPL%20%7C%20Implementasi%20Perancangan%20Perangkat%20Lunak/IF2514503%20-%20Software%20Implementation%20and%20Testing%20Project/backend/src/controllers/authController.js), and the passwordless UI guard in [`AppNavbar.vue`](file:///home/perhanjay/Documents/Koolyeah/Semester%205/IPPL%20%7C%20Implementasi%20Perancangan%20Perangkat%20Lunak/IF2514503%20-%20Software%20Implementation%20and%20Testing%20Project/frontend/src/components/AppNavbar.vue). Local accounts use `Pinia` + `localStorage` (`polaris_token`) rather than HTTP-only cookies. See `proposal.md` for motivation.

## Goals / Non-Goals

**Goals:**
- Server-handled OAuth 2.0 Authorization Code + PKCE with cryptographic OIDC ID token verification (`google-auth-library`).
- Never expose a signed Polaris JWT in browser redirect URLs (use a 2-minute, single-use opaque exchange code consumed via `POST /api/v1/auth/google/exchange`).
- Safe Redis + memory fallback state/exchange stores matching [`EmailVerificationService`](file:///home/perhanjay/Documents/Koolyeah/Semester%205/IPPL%20%7C%20Implementasi%20Perancangan%20Perangkat%20Lunak/IF2514503%20-%20Software%20Implementation%20and%20Testing%20Project/backend/src/services/emailVerificationService.js) (`GETDEL` single-claim, SHA-256 hashed keys).
- Auto-link verified Google accounts (`email_verified === true`) to matching existing local `User` accounts seamlessly.

**Non-Goals:**
- Cloudflare Turnstile bot protection (kept separate).
- Refresh-token rotation or storing Google OAuth access/refresh tokens in PostgreSQL (Polaris only uses Google as an identity assertion at login time).
- Unlinking OAuth providers in account settings UI.

## Decisions

1. **Server-side Authorization Code + PKCE + One-Time Exchange Code (instead of Google One Tap ID token POST from client or JWT in redirect query)**
   - *Rationale:* Standard full-page browser redirect (`GET /api/v1/auth/google`) works reliably across browsers with third-party cookie blocking and avoids exposing JWTs in browser history/referer headers or server logs (`?code=<2-min single-use opaque code>` -> `POST /api/v1/auth/google/exchange`).
   - *Alternative considered:* Redirecting straight to `/dashboard?token=<jwt>` — rejected due to JWT leakage in URLs/logs.

2. **`google-auth-library` (`OAuth2Client`) with injectable test adapter**
   - *Rationale:* `google-auth-library` validates Google OIDC ID token RS256 signatures against Google JWKS certs, `aud`, `iss`, and expiry cleanly. Making the Google OAuth client/exchanger injectable (`_setOAuthClientForTest`) allows deterministic Vitest/Node unit + supertest integration tests without network dependency.
   - *Alternative considered:* Manual `fetch` to Google userinfo + custom JWT cert parsing — more error-prone cryptographic verification code to maintain.

3. **Verified-Email Auto-Link Transaction (`(provider, sub)` first, then `email` fallback)**
   - *Rationale:* Checking `authAccount.findUnique({ where: { provider_providerAccountId: { provider: 'google', providerAccountId: sub } } })` first supports users who later change or keep email consistency; if absent and `email_verified === true`, looking up `user.findUnique({ where: { email } })` links `AuthAccount` to that user inside `$transaction` (handling rare `P2002` races safely) without clearing their existing `passwordHash` or double-granting welcome tokens.
   - *Alternative considered:* Blocking auto-link — rejected per owner decision to keep sign-in frictionless once Google confirms email ownership.

4. **Frontend `/api/v1/auth/providers` Discovery & Nginx/Vite Compatibility**
   - *Rationale:* Frontend navigates via full-page redirect `<a href="/api/v1/auth/google">` or `window.location.assign('/api/v1/auth/google')`, routed cleanly through Vite dev proxy (`/api`) and production reverse proxies without hardcoding backend hostnames. `LoginView.vue` / `RegisterView.vue` check `GET /api/v1/auth/providers` so local setups without Google credentials hide or disable the button gracefully rather than breaking with 503.

## Risks / Trade-offs

- **Proxy/Port mismatch on `GOOGLE_REDIRECT_URI`:** In Docker dev (`localhost:5174` frontend vs `localhost:5000` backend) vs local Vite (`localhost:5173`), `GOOGLE_REDIRECT_URI` registered in Google Cloud Console must match the exact URL Google calls back (either `http://localhost:5000/api/v1/auth/google/callback` directly or `http://localhost:5173/api/v1/auth/google/callback` proxied) → Mitigation: document exact local & Docker examples in `.env.example` and `docker-compose.yml` and redirect back to `${APP_BASE_URL}/auth/google/callback`.
- **Same-user concurrent callback clicks:** Double callback hits on the same browser tab could race on `AuthAccount` insert or `code` exchange → Mitigation: atomic `GETDEL` on both `state` (`auth:oauth:state:<hash>`) and handoff `code` (`auth:oauth:code:<hash>`), plus PostgreSQL `$transaction` handling `P2002`.
