# Carapace completion

This package provides Carapace-backed editor completion and shell-history execution inside Pi.

## Language

**Shell profile**:
One supported shell family pairing external interactive history provenance with execution through that same shell family.
_Avoid_: shell backend, history shell

**History entry**:
One command recovered from the active shell profile's external interactive history. Its command text remains the executable multiline original even when picker rows use a flattened representation.
_Avoid_: history line, picker item

**Raw history entry**:
A history entry as recovered by a shell-specific adapter before picker cap, filtering, ordering, or deduplication policy is applied.
_Avoid_: unfiltered row, source line

**Flattened command text**:
The single-line representation of a multiline history entry used only for picker display and filtering. It is never the text executed after selection.
_Avoid_: normalized command, execution text

**Extension entrypoint**:
A file in `extensions/` that default-exports a Pi extension factory and owns all Pi-facing imports and host composition for its feature. The package's only extension entrypoints are `carapace-completion` and `shell-history`.
_Avoid_: extension module, plugin file

**Pi-facing composition**:
Entrypoint code that adapts Pi-owned behavior — settings access, editor autocomplete registration, UI picker presentation, notifications, `pi.exec`, Bash operations, truncation, and spill integration — into narrow local values or callbacks for shared implementation.
_Avoid_: glue code, host layer

**Pi-free shared implementation**:
Code under `shared/` organized by feature (`completion` and `history`) that has no runtime or type-only imports from Pi packages and receives host behavior through narrow structural interfaces. In this package `shared` means Pi-free package implementation, not only code reused by both features.
_Avoid_: common code, core library
