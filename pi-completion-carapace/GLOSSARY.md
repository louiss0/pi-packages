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
