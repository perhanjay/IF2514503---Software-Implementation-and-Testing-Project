---
type: reference
title: Current user workflows
description: Frontend route surfaces and API operations found in the current source tree.
tags: [workflows, frontend, api]
status: draft
sources:
  - resource: ../../frontend/src/router/index.js
    id: frontend-routes
    title: Vue route configuration
  - resource: ../../backend/src/routes/sessionRoutes.js
    id: session-api
    title: Session endpoints
  - resource: ../../backend/src/routes/workbenchRoutes.js
    id: workbench-api
    title: Workbench endpoints
  - resource: ../../backend/src/routes/walletRoutes.js
    id: wallet-api
    title: Wallet endpoints
  - resource: ../../backend/src/routes/adminUserRoutes.js
    id: admin-users-api
    title: Admin user endpoints
  - resource: ../../backend/src/routes/adminTransactionRoutes.js
    id: admin-transactions-api
    title: Admin transaction endpoints
---

# Current user workflows

## Observed in code

The frontend route table currently defines:

| Route | Surface |
|---|---|
| `/` | Landing page |
| `/login`, `/register` | Authentication |
| `/dashboard` | Studio workspace |
| `/workbench` | Audio Workbench |
| `/billing` and `/wallet` | Billing / wallet |
| `/admin/users`, `/admin/transactions` | Admin tools |

The session API exposes session listing/details, upload initialization or direct upload, integrity verification, classification and manual labeling/pair management, diagnostics, automatic/custom repairs, audio sources, repaired-session download, and PDF report download.

The workbench API exposes separation jobs, job status and downloads, sending results to a session, splitting, split downloads, and export. Routes use authentication and the audio-engineer authorization middleware.

## Open / needs confirmation

- These routes show available surfaces, not the complete user journey or expected business rules.
- Confirm guest access, role boundaries, token charges/refunds, and workflow state transitions against current product intent.
- The route guard currently redirects administrators away from consumer workspace, workbench, and billing routes. Confirm whether this is intended policy.
