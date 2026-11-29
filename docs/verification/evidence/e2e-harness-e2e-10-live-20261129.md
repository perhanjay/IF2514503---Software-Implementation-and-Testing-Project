# E2E-10 Reusable Harness Run

**Command:** `npm run e2e:live -- E2E-10` from `frontend/`  
**Environment:** User-started Docker Compose stack; backend confirmed `MIDTRANS_IS_PRODUCTION=false`; disposable engineer account; fresh headless Chromium profile.

## Result

**Passed 5/5 checks for the scoped checkout-order behavior.** The browser registered a disposable engineer with a 5-token welcome balance, opened Billing, and submitted the default `PKG-25` package. PostgreSQL contained the matching `PENDING` order for 25 tokens / IDR 50,000, with a sandbox redirect URL. The Snap token was the application's `DEMO-SNAP-TOKEN` fallback (`demoFallback: true`), so a gateway-generated Snap token and successful Midtrans provider integration were not verified.

The order remained pending; the wallet stayed at 5 and there were no ledger transactions referencing the order. No payment confirmation, settlement, webhook, or charge was initiated. Cleanup deleted the disposable account; follow-up checks found no remaining account, token orders, or ledger rows.

The full test and coverage suites were not run. This supplemental live E2E is not part of the 598/598 automated-suite baseline. The first exploratory run timed out only because the harness looked for title-case text while the UI rendered uppercase; the API had returned HTTP 201 and rendered the order. The assertion was made case-insensitive and the final run passed.
