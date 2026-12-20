---

status: accepted
date: 2026-12-20
---

# 0002 — Trust adapters preserve package-manager semantics

npm, pnpm, and Bun build approval is implemented through capability-specific
adapters that expose real differences instead of flattening them into one
pretend-uniform trust model.

## Context

The three package managers Pi supports have different approval models. pnpm
uses `allowBuilds` and can express exact selectors; Bun uses name-only
`trustedDependencies`; npm uses `allowScripts` with version-pinned approvals
and explicit denials in modern versions. npm 11 only previews the modern
behavior, while npm 12 enforces it. Bun has a curated default trust list and
cannot always trust non-registry dependencies by name.

A lowest-common-denominator interface would either hide those differences or
make false security claims. A completely manager-specific UI would duplicate
workflow logic and make the approvals view incoherent.

## Decision

Use one approval workflow over package-manager-specific trust adapters. The
shared workflow owns pending-review presentation, exact script display, user
choice, and history. Each adapter owns capability detection, manager-specific
granularity, unsupported cases, and warnings.

## Consequences

- pnpm can offer exact-artifact and user-selected breadth where supported.
- Bun must warn that approval is name-only and covers future versions.
- npm 11 must be labeled advisory/retroactive rather than review-before-
  execution.
- Unsupported cases remain visible instead of being silently ignored.
- pnpm agent-skill approval is detected in slice 1 but deferred because it is a
  separate capability with its own selection semantics.
