# API-COV-008: completed backend coverage run summary

- Completed: 2026-11-27 23:13:57 Asia/Makassar
- Command: `npm run test:coverage` from `backend/`
- Environment: running PostgreSQL, Redis, and MinIO services
- Result: 288 passed, 0 failed, 0 cancelled; 72 suites
- Aggregate coverage: 96.12% lines, 84.66% branches, 92.86% functions
- `sessionService.js`: 95.50% lines, 84.06% branches, 95.00% functions
- Exit status: 0

This summary records the completed run output captured during verification. The original raw log at `backend-coverage-latest.log` was overwritten by the subsequent 2026-11-28 attempt, which could not connect to the database after the Docker daemon stopped. That incomplete infrastructure attempt is preserved separately as [backend-coverage-infrastructure-attempt-20261128.log](backend-coverage-infrastructure-attempt-20261128.log).
