# Atuin completion

This package provides Atuin-backed shell-history completion, picker search,
execution-aware history recording, account lifecycle management, and
Atuin 18.30.x-compatible sync inside Pi.

## Language

**Extension entrypoint**:
A file in `extensions/` that default-exports a Pi extension factory and owns
all Pi-facing imports and host composition for its feature. The package's
only extension entrypoints are `atuin-completion`, `atuin-history`, and
`atuin-account`.
_Avoid_: extension module, plugin file

**Pi-facing composition**:
Entrypoint code that adapts Pi-owned behavior — settings access, editor
autocomplete registration, UI picker presentation, notifications, `pi.exec`,
Bash operations, and command/shortcut registration — into narrow local values
or callbacks for shared implementation.
_Avoid_: glue code, host layer

**Pi-free shared implementation**:
Code under `shared/` organized by feature that has no runtime or type-only
imports from Pi packages and receives host behavior through narrow structural
interfaces. In this package `shared` means Pi-free package implementation, not
only code reused by all three entrypoints.
_Avoid_: common code, core library

**Atuin backend**:
The storage/sync access path selected by the `backend` setting: `auto`,
`direct`, or `cli`. `auto` prefers the pinned direct backend pinned to Atuin
18.30.x and falls back to the Atuin CLI only for documented capability gaps.
_Avoid_: driver, provider

**Pinned compatibility boundary**:
The fixed Atuin 18.30.x contract for direct database writes, encryption,
record layout, sync behavior, and daemon IPC. Unknown or partially understood
schemas and protocols fail closed for writes.
_Avoid_: version range, best effort

**Daemon IPC session**:
The verified `shared/daemon/` channel to a running Atuin 18.30.x daemon:
transport location (Unix socket candidates or Windows localhost TCP), the
`x-atuin-build` handshake, and the history lifecycle RPCs (`Status`,
`StartHistory`, `EndHistory`, `CancelHistory`, `DeleteHistory`, `LoggedIn`).
Only verified pinned builds are accepted; unsupported or unverifiable daemons
fail closed.
_Avoid_: daemon client, IPC wrapper

**Atuin state inspection**:
The read-only, Pi-free detection under `shared/state/` that resolves Atuin
paths and effective config, verifies each local store against the pinned
schema, and reports auth/key/daemon/backend status as an `AtuinStateSnapshot`.
Secrets are reduced to presence flags and never reach the snapshot; the
`atuin-account` entrypoint renders it for `/atuin`.
_Avoid_: health check, status command logic
