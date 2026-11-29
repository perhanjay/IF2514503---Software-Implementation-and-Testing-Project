# E2E-03 Live Repair, Audition, and Download Journey

**Run time:** 2026-11-28 12:12 UTC  
**Environment:** User's live Docker frontend/backend, PostgreSQL, Redis, and MinIO; fresh headless Chromium profile.  
**Fixture:** `sample-stems/polaris_multitrack_session_passed.zip` (8 WAV stems).  
**Driver:** One-off Chromium DevTools Protocol run; no browser-test dependency was added. This supplemental journey is outside the 598/598 full-suite count.

## Setup and diagnostic precondition

- Registered a disposable engineer through the UI.
- Seeded a test-only +2 `TOPUP` transaction and corresponding wallet increment in one PostgreSQL transaction. This brought the welcome-grant wallet from 5 to 7 tokens and did not call a payment provider.
- Uploaded the 8-track ZIP, classified and diagnosed it through the browser; the anomalous fixture displayed `Audit 64/100` (database health score 64.1).

## Repair and audition

| Check | Result |
|---|---|
| Auto repair API | HTTP 200 |
| Session state | `REPAIRED`; health score 98 |
| Repaired tracks | 8 of 8 had `REPAIRED` status and a separate `repairedStorageKey` |
| Repair ledger | Exactly one `DEDUCTION` of -5 tokens for repair; zero `REFUND` rows |
| Wallet after repair | 2 tokens |
| Audio sources | `GET /api/v1/sessions/{id}/audio-sources` returned 200 |
| A/B controls | Selecting `A: Audio Asli` and `B: Hasil Perbaikan` each set `aria-pressed=true` |
| Mono control | `Mono Check (L+R)` toggled true, then false |

## Download responses

| Artifact | HTTP result | Content type | Size | Signature |
|---|---:|---|---:|---|
| Repaired ZIP | 200 | `application/zip` | 1,781,092 bytes | `PK` |
| Diagnostic PDF | 200 | `application/pdf` | 8,714 bytes | `%PDF-` |

Each response was received by the browser and its body was inspected through the browser protocol. The PDF created exactly one -2 token report `DEDUCTION`; the final wallet balance was 0. The final session remained `REPAIRED`, with 8 tracks and 8 repaired storage keys.

## Cleanup

Deleted the exact disposable account and its cascading session/database rows. Deleted all 16 original and repaired MinIO objects and confirmed all 16 were absent afterward. A follow-up user lookup confirmed the account was absent.

The 64.1 score was the observed diagnostic output for this fixture; it was a successful anomaly detection result, not treated as a defect.
