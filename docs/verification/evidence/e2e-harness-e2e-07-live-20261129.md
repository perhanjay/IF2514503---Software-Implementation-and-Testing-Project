# E2E-07 Reusable Harness Run

**Run date:** 2026-11-29 UTC; exact time not retained.
**Command:** `npm run e2e:live -- E2E-07` from `frontend/`
**Environment:** User-started Docker Compose frontend/backend and PostgreSQL; headless Chromium; authorized admin credentials supplied at runtime through environment variables.
**Target:** One uniquely named disposable engineer with a fixture-seeded ledger TOPUP. The fixture used `WalletService.creditToken`; it did not invoke Midtrans or claim payment-provider coverage.
**Result:** Passed, 9/9 final scenario checks.

| Check | Result and evidence |
|---|---|
| Disposable user and grant | Passed; registration created an active engineer with a 5-token balance. |
| Ledger fixture | Passed; one +2 TOPUP with a unique description persisted and raised the balance to 7. |
| Admin transaction page | Passed; an authorized admin opened `/admin/transactions`. |
| Exact-description search | Passed; the UI showed the matching row and an authenticated API query returned 200 with exactly one matching database transaction. |
| Combined type and text filter | Passed; `Top-Up` remained selected while the unique search term remained active and the seeded row stayed visible. |
| Transaction-to-user detail link | Passed; the drawer identified the same engineer, showed balance 7, and included the seeded ledger entry. |
| Empty filtered result | Passed; `Pemakaian` returned the visible “no transactions found” state for the TOPUP-only search. |
| Reset filters | Passed; reset cleared both the search term and transaction type filter. |
| Cleanup | Passed; deleted the disposable account and confirmed both the account and all associated token transactions were absent. |

Initial focused attempts exposed harness assertion issues: the detail drawer loaded after its header, CSS uppercased labels, and DOM text split adjacent balance elements. Each attempt cleaned up its disposable user. The wait now targets loaded drawer sections and assertions normalize/case-fold display text; the final run passed all checks. These were harness synchronization/assertion issues, not observed product failures. No full test or coverage suite was run; this supplemental browser run is not included in the 598/598 suite baseline.
