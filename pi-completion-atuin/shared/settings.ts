/**
 * Pi-free extension settings contract for pi-completion-atuin.
 *
 * This module holds only declarative types and defaults. Pi-facing
 * registration and reads stay in `extensions/` entrypoints; behavior that
 * consumes these values lives in later `shared/` modules.
 */

/**
 * Atuin backend selection. `auto` prefers the pinned direct backend and
 * falls back to the Atuin CLI only for documented capability gaps.
 */
export type AtuinBackend = "auto" | "direct" | "cli";

/** Completion tuning shared by the inline completion and picker surfaces. */
export interface AtuinCompletionSettings {
  /** Show inline completions while typing shell commands. */
  inlineCompletion: boolean;
  /** Minimum typed command characters before inline completion triggers. */
  triggerAfterChars: number;
  /** Exclude commands that exited non-zero from inline suggestions. */
  excludeFailedInline: boolean;
  /** Maximum number of inline suggestions shown at once. */
  maxInlineSuggestions: number;
}

/**
 * History-storage privacy filters, mirroring the pinned upstream settings
 * (`history_filter`, `cwd_filter`, `secrets_filter`,
 * `strip_trailing_whitespace`, `store_failed` in Atuin 18.30.x
 * `crates/atuin-client/src/settings.rs`).
 *
 * `historyFilter`/`cwdFilter` are Rust `regex`-crate sources evaluated
 * through `rregex`; any match drops the entry. `secretsFilter` is the
 * explicit opt-out for credential detection — when `false`, commands that
 * look like they hold a secret are still stored (upstream
 * `secrets_filter = false`), and builtin secret redaction is disabled while
 * user `redact_patterns` still apply.
 */
export interface AtuinHistoryFilterSettings {
  /** Regex sources matched against the command; any match drops the entry. */
  historyFilter: string[];
  /** Regex sources matched against the working directory; any match drops. */
  cwdFilter: string[];
  /** Drop commands that look like they hold a credential. Upstream default: true. */
  secretsFilter: boolean;
  /** Trim unescaped trailing spaces/tabs before storage. Upstream default: true. */
  stripTrailingWhitespace: boolean;
  /** Store commands that exited non-zero (upstream `store_failed`). Default: true. */
  storeFailed: boolean;
}

/** Extension settings as consumed by shared implementation modules. */
export interface AtuinExtensionSettings {
  backend: AtuinBackend;
  completion: AtuinCompletionSettings;
  history: AtuinHistoryFilterSettings;
}

/** Spec-fixed defaults for every tunable extension setting. */
export const DEFAULT_ATUIN_EXTENSION_SETTINGS: AtuinExtensionSettings = {
  backend: "auto",
  completion: {
    inlineCompletion: true,
    triggerAfterChars: 2,
    excludeFailedInline: true,
    maxInlineSuggestions: 10,
  },
  history: {
    historyFilter: [],
    cwdFilter: [],
    secretsFilter: true,
    stripTrailingWhitespace: true,
    storeFailed: true,
  },
};
