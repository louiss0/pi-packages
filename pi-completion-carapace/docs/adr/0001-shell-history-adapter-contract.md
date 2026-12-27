# Shell history adapter contract

Shell-specific adapters own byte decoding and source access, while the shared history normalizer owns picker policy. Adapters return chronological raw entries as command text plus ordinals, where a larger ordinal is newer; the normalizer caps the newest 200 raw entries, presents them newest-first, omits blank and leading Pi invocations, deduplicates trimmed case-sensitive command text, and keeps the newest occurrence.

Malformed or unrecognized records are omitted locally and reported as non-fatal adapter issues without discarding neighboring valid entries. A missing, unreadable, or otherwise unavailable source is an unavailable result rather than a malformed history file. Multiline command text is preserved verbatim for execution; only picker display/filter text is flattened with the visible line-break glyph.

This split keeps five shell adapters from reimplementing picker policy differently while avoiding a lowest-common-denominator history parser that would corrupt shell-specific byte formats.
