---

status: accepted
date: 2026-12-20
---

# 0003 — Bun managed roots start with an empty trust list

Managed Bun install roots are initialized with `trustedDependencies: []` so
Bun's curated default allowlist cannot execute dependency scripts before
`/extmgr` review.

## Context

Bun is default-secure for most packages, but it also ships a curated allowlist
of popular packages whose lifecycle scripts may run automatically. Pi invokes
Bun itself; `/extmgr` cannot add an ignore-scripts flag to Pi's install
arguments. Writing an explicit empty trust list is the available root-local way
to make even curated-default packages wait for review.

The trade-off is that this is stricter than native Bun behavior and changes the
meaning of the managed root's `package.json`. It may require approval for
popular packages that Bun otherwise would have trusted automatically.

## Decision

`/extmgr` initializes managed Bun roots with an explicit empty
`trustedDependencies` list before lifecycle operations. Trust additions are
user decisions and remain visibly name-only.

## Consequences

- Popular but previously trusted packages may require explicit review.
- The managed root's Bun behavior intentionally differs from a normal Bun
  project.
- Because Bun trust remains name-only, future versions of an approved package
  name can run scripts without a fresh enforced review; the UI must warn about
  this rather than imply exact-version enforcement.
