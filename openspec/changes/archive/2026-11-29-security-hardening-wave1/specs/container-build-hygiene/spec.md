# Container Build Hygiene Specification

## Purpose

Prevent local and deployment `.env` secret files from being included in Docker build contexts and baked into backend or frontend container image layers.

## ADDED Requirements

### Requirement: Docker build context exclusion of environment secret files
The repository root `.dockerignore` SHALL exclude `.env`, `.env.*`, and nested `**/.env` / `**/.env.*` files (while permitting `.env.example`) so `docker build` and `docker compose build` never copy workspace `.env` credentials into container layers.

#### Scenario: Local backend or root env files excluded from Docker build context
- **WHEN** `backend/.env` or root `.env` exists in the workspace during a Docker build
- **THEN** `.dockerignore` rules SHALL exclude those secret files from the build context while leaving `.env.example` available if referenced
