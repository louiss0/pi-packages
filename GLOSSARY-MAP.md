# Domain glossary map

This workspace uses package-scoped domain contexts.
Read only the contexts relevant to the task; read all affected
contexts for cross-package work.

## Existing sources

### Carapace completion — `pi-completion-carapace`

Read the [Carapace completion glossary](pi-completion-carapace/GLOSSARY.md)
for the package's vocabulary: shell profile, history entry, raw history
entry, flattened command text, extension entrypoint, Pi-facing composition,
and Pi-free shared implementation. Consult its
[decision records](pi-completion-carapace/docs/adr/) before changing
completion, history-adapter, or execution contracts.

### Atuin completion — `pi-completion-atuin`

Read the [Atuin completion glossary](pi-completion-atuin/GLOSSARY.md)
for the package's vocabulary: extension entrypoint, Pi-facing composition,
Pi-free shared implementation, Atuin backend, and pinned compatibility
boundary. Consult its [decision records](pi-completion-atuin/docs/adr/)
before changing entrypoint, shared-boundary, or backend-selection contracts.

### Agent-resource authoring — `pi-agent-resource`

Read the [Agent Resources glossary](pi-agent-resource/GLOSSARY.md)
for the established vocabulary: agent definition, subagent runtime,
agent manager, and runtime profile. Agent-resource authoring produces
definitions for subagent runtimes; it does not execute those agents.

### Extension package management — `pi-extension-manager`

Read the [Extension package management glossary](pi-extension-manager/GLOSSARY.md)
for the package's vocabulary: Pi package, managed package, package source,
install scope, package resource, standalone extension, discovery provider,
trust review, artifact inspection, build approval, approval decision, update
monitor, and legacy install root. Consult its [slice-1 specification](pi-extension-manager/docs/SPEC.md)
and [decision records](pi-extension-manager/docs/adr/) before changing package
lifecycle, trust-review, or approval behavior.

### Subagent execution — `pi-tiered-subagents`

Read the [Subagent execution glossary](pi-tiered-subagents/GLOSSARY.md)
for the package's own vocabulary: agent definition, definition file,
identifier, layer, tool selection, shipped specialist, and parent snapshot.

Consult the inherited
[decision records](pi-tiered-subagents/docs/decisions/)
when changing source-derived behaviour, and this package's own
[decision records](pi-tiered-subagents/docs/adr/) for the decisions this
derivative made.

The [specification](pi-tiered-subagents/docs/SPEC.md) records agreed
requirements, not a glossary or evidence of completed implementation;
[the status report](pi-tiered-subagents/docs/status.md) records what is
implemented.

## Extending the map

Add links to package glossaries as terminology is established.
Keep each definition authoritative in one place; link existing sources
rather than duplicating them.

Use package-local ADRs for package decisions and root ADRs for
cross-package decisions. Missing documents do not block exploration.
