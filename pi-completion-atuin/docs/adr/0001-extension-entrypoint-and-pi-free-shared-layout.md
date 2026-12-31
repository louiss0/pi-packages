# Extension entrypoint and Pi-free shared layout

The `extensions/` directory is reserved for Pi extension entrypoints so the
package resource contract is visible: exactly `extensions/atuin-completion.ts`,
`extensions/atuin-history.ts`, and `extensions/atuin-account.ts` are declared
in the package manifest. Tests and implementation modules do not live there,
and there is no `extensions/index.ts` that could mask sibling entrypoints
during discovery.

Implementation lives under `shared/` organized by feature. In this package
`shared` means Pi-free package implementation, not strictly code reused by all
entrypoints. Feature-specific implementation has the same coherent home as
common implementation, while the boundary remains enforceable: no runtime
imports, type-only imports, extension-settings imports, or Pi UI component
imports are allowed under `shared/`.

Pi-owned behavior stays in the entrypoints as inline Pi-facing composition:
`pi.exec` adaptation, settings registration and raw reads, autocomplete
provider registration, picker UI presentation, notification adaptation, Bash
operations construction, and command/shortcut registration. Shared
implementation receives already-adapted narrow local structural interfaces and
callbacks, which keeps completion, history, recording, sync, and account logic
testable without Pi.

The trade-off is a small amount of composition code in the entrypoints instead
of reusable host abstractions. That keeps host coupling visible at the outer
boundary and prevents Pi types or runtime assumptions from leaking into
implementation modules.
