---
type: reference
title: Existing documentation inventory
description: Map of legacy and active documentation groups, with known conflicts requiring reconciliation.
tags: [documentation, governance]
status: draft
sources:
  - resource: ../SRS_11241056_Polaris-Audio_IPPL_B.md
    id: srs
    title: Historical software requirements specification
  - resource: ../SDD_11241056_Polaris-Audio_IPPL_B.md
    id: sdd
    title: Historical software design description
  - resource: ../FEATURE_BACKLOG.md
    id: feature-backlog
    title: Feature backlog
  - resource: ../UI_MIGRATION_BACKLOG.md
    id: ui-backlog
    title: UI migration backlog
  - resource: ../../DESIGN.md
    id: design-contract
    title: Current design direction document
  - resource: ../../AGENTS.md
    id: workspace-guidelines
    title: Workspace guidelines supplied to coding agents
---

# Existing documentation inventory

## Groups found

- Root project overview and agent/workspace rules: `README.md`, `AGENTS.md`.
- Product requirements and design: `docs/SRS_*.md`, `docs/SDD_*.md`.
- Testing and contribution guidance: `docs/BLACKBOX_TESTING.md`, `docs/CONTRIBUTING.md`.
- Feature and UI planning: `docs/FEATURE_BACKLOG.md`, `docs/UI_MIGRATION_BACKLOG.md`, `docs/superpowers/`.
- Diagrams: `docs/diagrams/`.
- Design system: root `DESIGN.md` and `design/`.

## Known conflict

The supplied workspace guidelines describe the older sharp-corner editorial design, while root `DESIGN.md` describes the newer rounded “Retro Studio & Frosted Notebook” direction. The UI migration backlog also contains status notes that may no longer match the current source. Treat these as conflicting historical inputs until a maintainer confirms the current product decision.

The SRS and SDD remain useful as historical context but should not be assumed to describe the current implementation. This bundle does not silently replace or rewrite them.

## Reconciliation approach

Use this inventory as a starting point. For each legacy document, decide whether it is historical, needs reconciliation, or should be superseded. Update this bundle only after claims have been checked against implementation or confirmed as product intent.
