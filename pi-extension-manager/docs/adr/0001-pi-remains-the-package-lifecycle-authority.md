---

status: accepted
date: 2026-12-20
---

# 0001 — Pi remains the package lifecycle authority

`/extmgr` delegates managed npm, git, and local package lifecycle operations to
Pi instead of implementing a parallel installer.

## Context

Pi already owns the meaning of managed package sources, install scopes,
settings records, git checkouts, local package loading, and reload behavior.
Reimplementing those rules inside an extension would create a second lifecycle
that could drift from Pi and leave Pi's own package records inconsistent. The
old third-party manager also built over Pi's package-management services rather
than replacing them.

The alternative is attractive only where Pi does not yet expose enough control,
especially pre-fetched git artifact inspection. That limitation is real, but it
does not justify duplicating the whole lifecycle.

## Decision

Pi is the authority for installing, removing, updating, and recording managed
packages. `/extmgr` may inspect artifacts before invoking Pi and may inspect
package-manager state afterward, but lifecycle mutations go through Pi whenever
Pi supports the operation.

## Consequences

- Behavior stays aligned with Pi's own npm, git, and local package semantics.
- Limitations in Pi's API must be surfaced honestly rather than hidden.
- If exact reviewed-git-artifact installation cannot be expressed through Pi,
  the implementation must say so instead of claiming perfect pre-install
  review.
- Yarn is out of scope because Pi does not support Yarn as a managed
  package-manager backend.
