# Workbench Test Development Notes — 2026-11-28

These were test-authoring failures during API-COV-020 through API-COV-026. They did not indicate product defects. Final corrected focused and full-suite runs are linked from the [test execution report](../TEST_EXECUTION_REPORT.md).

## S3 error injection initially targeted the wrong process

- **Attempt:** Mock the backend `s3Client.send` method while exercising `POST /api/v1/workbench/split`.
- **Observed:** The split route delegates source retrieval to the separate Python worker process, which uses its own S3 client. The API returned the worker's `NoSuchKey` error instead of the injected `Synthetic S3 transport failure`.
- **Classification:** Test seam mismatch; no product defect established.
- **Correction:** Move the injection to the split ZIP download endpoint, whose WAV24 path calls backend `fetchS3Buffer` directly. The focused Workbench suite then passed 22/22, including the intended non-404 error propagation check.

## Timeout assertion expected the wrong worker mode label

- **Attempt:** Verify the simulated timeout response matched `Worker split melebihi batas waktu`.
- **Observed:** The implementation reported `Worker --split-stdin melebihi batas waktu (180000 ms)` because the split operation's mode argument is `--split-stdin`.
- **Classification:** Assertion mismatch; timeout behavior, kill, and refund had executed, but assertions stopped before wallet checks.
- **Correction:** Match the stable message structure rather than a hard-coded mode label. The focused Workbench suite passed 24/24, confirming the timeout error and 3-token refund; API-COV-022 passed 309/309 across 77 suites.

## Recognized worker validation error expected a server-error log

- **Attempt:** Verify a simulated worker `ValueError` containing the recognized silence-validation message maps to HTTP 400 and refunds the splitter charge; the first assertion also expected a `[Workbench Error]` log.
- **Observed:** The response was HTTP 400 as intended, but `WorkbenchController.handleError` logs only errors with status 500 or above. The incorrect log assertion stopped the first focused run before refund assertions completed. Evidence: [initial focused failure](backend-workbench-focused-20261128-worker-validation.log).
- **Classification:** White-box assertion mismatch, not a product defect.
- **Correction:** Assert that client validation errors are not logged as server failures. The focused suite and next full run are recorded as API-COV-026 in the [test execution report](../TEST_EXECUTION_REPORT.md).
