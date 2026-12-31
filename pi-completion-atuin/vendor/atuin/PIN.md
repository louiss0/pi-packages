# Vendored Atuin sources — pin

Every file under `vendor/atuin/v18.30.0/` is a verbatim copy of the file at
the same repo-relative path in `atuinsh/atuin` at the annotated tag
`v18.30.0` (commit `eff017fa79ae484acadacd3ef9ce9875432e4f97`).

- Repository: <https://github.com/atuinsh/atuin>
- Tag: `v18.30.0` (released 2026-12-30)
- Commit: `eff017fa79ae484acadacd3ef9ce9875432e4f97`
- License: MIT, Copyright (c) 2026 Atuin, Inc.
  (<https://github.com/atuinsh/atuin/blob/v18.30.0/LICENSE>)

## Files

| Vendored path                                   | Upstream path | Used for                                                                                                           |
| ----------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------ |
| `crates/atuin-common/src/secrets.rs`            | same          | `SECRET_PATTERNS`, macros, `contains_secret`, `redact`, `Redactor`                                                 |
| `crates/atuin-common/src/secrets/structural.rs` | same          | `STRUCTURAL_PATTERNS`, `NAMED_PATTERNS`, `is_placeholder`, `is_word`                                               |
| `crates/atuin-common/src/secrets/vendors.rs`    | same          | `VENDOR_PATTERNS`                                                                                                  |
| `crates/atuin-common/src/secrets/files.rs`      | same          | `SensitiveFiles` (reference only — capture surface, not ported)                                                    |
| `crates/atuin-common/src/filter.rs`             | same          | `OrFilter` (reference only — not used by history filtering)                                                        |
| `crates/atuin-client/src/settings.rs`           | same          | `history_filter`/`cwd_filter`/`secrets_filter`/`store_failed`/`strip_trailing_whitespace` definitions and defaults |
| `crates/atuin-client/src/history.rs`            | same          | `History::should_save` / `prepare_for_storage` semantics and upstream test cases                                   |
| `crates/atuin/src/command/client/history.rs`    | same          | `store_failed` end-of-command handling                                                                             |
| `crates/atuin-daemon/proto/common.proto`        | same          | `Uuid`/`HistoryId`/`RecordId` shared daemon messages                                                               |
| `crates/atuin-daemon/proto/history.proto`       | same          | `history.History` service: `Status`, `StartHistory`, `EndHistory`, `CancelHistory`, `DeleteHistory`, `LoggedIn`    |
| `crates/atuin-daemon/proto/search.proto`        | same          | `search.Search` service: `RebuildIndex` (post-sync index rebuild)                                                  |

## Regenerating

`scripts/generate-secret-detectors.ts` reads the `secrets*.rs` files above,
expands the `macro_rules!` definitions they contain, and emits
`shared/secrets/detectors.generated.ts`. To re-pin, replace the files under
this directory with the new tag's copies, update the commit above, and run
`pnpm nx run pi-completion-atuin:generate-detectors`.

The `*.proto` files are loaded at runtime by `shared/daemon/` via
`@grpc/proto-loader`; they are data files, not code inputs to the detector
generator.
