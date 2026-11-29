# Live API Black-Box Payment Webhook Run

**Test case:** BB-PAY-02, API/integration level  
**Environment:** Running Docker backend and PostgreSQL; backend confirmed sandbox mode; disposable account/order  
**Result:** Passed all 6 checks below.

1. The public registration API created a disposable engineer account with a persisted wallet balance of 5.
2. The public checkout API created a PostgreSQL `PENDING` `PKG-25` order for 25 tokens / IDR 50,000. The application used its `DEMO-SNAP-TOKEN` fallback.
3. A locally generated SHA-512 signed `settlement` callback was sent to the public webhook endpoint. It returned HTTP 200; PostgreSQL showed the order as `PAID`, payment type `qris_sandbox`, and a paid timestamp.
4. The wallet balance changed from 5 to 30.
5. Exactly one order-referenced `TOPUP` ledger row of +25 existed after settlement. Replaying the same signed callback returned the already-processed response, leaving balance at 30 and the matching ledger-row count at one.
6. Cleanup deleted the disposable account. Follow-up queries found no remaining user, orders, or transaction rows.

This exercises the live application API and PostgreSQL transaction path using a synthetic signed callback. It does **not** verify Midtrans-issued token creation, provider delivery, payment authorization, or a real settlement/charge. No full test or coverage suite was run.
