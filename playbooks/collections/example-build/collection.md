---
id: example-build
title: Example build
summary: Example suite: two ordered steps, listed inside the suite instead of under their category.
kind: suite
source: builtin
version: 1
updated: 2026-12-04
members: example-step-admin-accounts, example-step-groups
owns-members: true
tags: example
---

# Example build

## Intent
Example suite. It shows how a collection orders member playbooks and, with
owns-members set, lists them as its steps.

## Phases
Phase 1 - example-step-admin-accounts.
Phase 2 - example-step-groups.
