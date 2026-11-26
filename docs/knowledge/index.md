---
okf_version: "0.3"
title: Polaris Audio Project Knowledge
description: Code-inspected implementation notes and explicitly labeled open decisions for Polaris Audio.
license: MIT
---

# Polaris Audio Knowledge

This bundle is a concise, code-grounded map of the project. It does not supersede product decisions or the historical documents under `/docs/`.

## Concepts

- [Project architecture](architecture.md) — Runtime components and their responsibilities, checked against the current source tree.
- [User workflows](workflows.md) — Current frontend routes and API workflow surfaces.
- [Audio processing](audio-processing.md) — Worker capabilities and audio workflow boundaries.
- [Documentation inventory](documentation-inventory.md) — Existing documentation groups and known source-of-truth conflicts.

## Reading this bundle

Each concept separates **Observed in code** from **Open / needs confirmation**. “Observed” means source files were inspected; it does not imply automated tests were run or that the behavior is correct. Existing uncommitted changes were present during this inventory, so these notes describe that worktree state.
