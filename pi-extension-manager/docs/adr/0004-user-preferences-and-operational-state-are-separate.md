---

status: accepted
date: 2026-12-20
---

# 0004 — User preferences and operational state are separate

User-editable preferences live in the shared extension-settings store, while
caches, history, migration state, and update-monitor bookkeeping live in files
owned by this package.

## Context

This workspace already uses `@juanibiapina/pi-extension-settings` for settings
an operator is expected to inspect or edit. That store is a poor fit for private
operational state: cache payloads can be large, history is append-like,
migration bookkeeping is not a preference, and update-monitor timestamps are
implementation state rather than user intent.

Keeping everything in package-owned files would be simpler but inconsistent
with the workspace's settings pattern. Keeping everything in the shared store
would expose implementation details as if they were user configuration.

## Decision

Preferences such as update-monitor enablement and frequency belong in the
shared store through a small adapter. Operational state belongs in files owned
by `pi-extension-manager`. Serialization to the shared store's string values
happens only in that adapter.

## Consequences

- Users have one familiar place for editable extension preferences.
- Operational files can evolve without being presented as stable user
  configuration.
- Shared-store values that carry structure are serialized in exactly one
  adapter rather than scattered through the package.
- Migration import must distinguish old user preferences from old operational
  caches instead of copying `.extmgr-cache` wholesale.
