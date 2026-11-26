---
type: architecture
title: Polaris Audio project architecture
description: Current runtime components and their connections, based on repository source files.
tags: [architecture, backend, frontend, worker]
status: draft
sources:
  - resource: ../../backend/src/app.js
    id: express-app
    title: Express application route registration
  - resource: ../../backend/src/routes/sessionRoutes.js
    id: session-routes
    title: Session API routes
  - resource: ../../backend/src/routes/workbenchRoutes.js
    id: workbench-routes
    title: Workbench API routes
  - resource: ../../worker/src/worker.py
    id: worker-entry
    title: Python worker implementation
  - resource: ../../docker-compose.yml
    id: compose
    title: Docker Compose services
---

# Project architecture

## Observed in code

Polaris Audio is a multi-part web application. The frontend is a Vue application, the API is an Express application, and audio processing is implemented in a Python worker. PostgreSQL is accessed through Prisma; Redis and S3-compatible storage are used by the services and worker. The repository includes Docker Compose configuration for local infrastructure.

The Express app mounts versioned API routes for authentication, wallet, payments, sessions, administration, and workbench. Session processing endpoints are defined in [session routes](/backend/src/routes/sessionRoutes.js); workbench endpoints are defined in [workbench routes](/backend/src/routes/workbenchRoutes.js).

The worker source imports DSP, AI, repair, and workbench modules. Its code accesses Redis and S3-compatible storage. See [audio processing](/docs/knowledge/audio-processing.md) for the capabilities visible in the worker source.

## Boundaries

- Browser UI handles user interaction and multitrack auditioning.
- Express API exposes authenticated product workflows and coordinates application services.
- Python worker contains audio analysis and transformation functions.
- PostgreSQL persists application records; Redis supports job/queue coordination; S3-compatible storage holds audio objects.

These are source-level boundaries, not a verified deployment or runtime trace.

## Open / needs confirmation

- Confirm the intended production topology, retention policy, and whether all worker tasks currently run through the same queue mechanism.
- Confirm which system is authoritative for product requirements where source behavior and older SRS/SDD documents differ.
