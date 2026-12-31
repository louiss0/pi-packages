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

/**
 * Structural mirror of `SettingDefinition` from
 * `@juanibiapina/pi-extension-settings`. `shared/` cannot import the Pi
 * package (ADR: Pi-free modules), so entrypoints satisfy the real type
 * structurally when emitting `pi-extension-settings:register`.
 */
export interface AtuinSettingDefinition {
  /** Unique identifier for this setting within the extension. */
  id: string;
  /** Display label. */
  label: string;
  /** Optional description shown when selected. */
  description?: string;
  /** Default value when unset in the settings store. */
  defaultValue: string;
  /**
   * Values to cycle through; free-form input when omitted.
   * Mutually exclusive with `options` upstream.
   */
  values?: string[];
}

const COMPLETION_DEFAULTS = DEFAULT_ATUIN_EXTENSION_SETTINGS.completion;

/**
 * The full settings list registered under the `pi-completion-atuin`
 * extension name. Every entrypoint that emits
 * `pi-extension-settings:register` MUST emit this complete list: the
 * settings registry overwrites per extension name, so a partial list would
 * drop the other settings from the settings UI.
 */
export const ATUIN_EXTENSION_SETTING_DEFINITIONS: AtuinSettingDefinition[] = [
  {
    id: "backend",
    label: "Backend",
    description:
      "Atuin backend: auto prefers the pinned direct backend; cli shells out to the atuin CLI",
    defaultValue: DEFAULT_ATUIN_EXTENSION_SETTINGS.backend,
    values: ["auto", "direct", "cli"],
  },
  {
    id: "inlineCompletion",
    label: "Inline completion",
    description:
      "Suggest Atuin history commands inline while typing ! shell commands",
    defaultValue: String(COMPLETION_DEFAULTS.inlineCompletion),
    values: ["true", "false"],
  },
  {
    id: "triggerAfterChars",
    label: "Inline trigger length",
    description:
      "Minimum typed command characters before inline completion triggers",
    defaultValue: String(COMPLETION_DEFAULTS.triggerAfterChars),
    values: ["1", "2", "3", "4", "5"],
  },
  {
    id: "excludeFailedInline",
    label: "Exclude failed commands",
    description:
      "Hide commands whose recorded runs all exited non-zero from inline suggestions",
    defaultValue: String(COMPLETION_DEFAULTS.excludeFailedInline),
    values: ["true", "false"],
  },
  {
    id: "maxInlineSuggestions",
    label: "Inline suggestion limit",
    description: "Maximum number of inline history suggestions shown at once",
    defaultValue: String(COMPLETION_DEFAULTS.maxInlineSuggestions),
    values: ["3", "5", "10", "15", "20"],
  },
];

/** Raw string values read from the extension settings store. */
export interface RawCompletionSettings {
  inlineCompletion?: string | undefined;
  triggerAfterChars?: string | undefined;
  excludeFailedInline?: string | undefined;
  maxInlineSuggestions?: string | undefined;
}

function parseBoolSetting(raw: string | undefined, fallback: boolean): boolean {
  if (raw === "true") {
    return true;
  }
  if (raw === "false") {
    return false;
  }
  return fallback;
}

function parsePositiveIntSetting(
  raw: string | undefined,
  fallback: number,
): number {
  if (raw !== undefined && /^\d+$/.test(raw)) {
    const value = Number.parseInt(raw, 10);
    if (value >= 1) {
      return value;
    }
  }
  return fallback;
}

/**
 * Resolve raw settings-store strings into typed completion settings.
 * Unrecognized values degrade to the spec defaults — never fatal.
 */
export function resolveCompletionSettings(
  raw: RawCompletionSettings,
): AtuinCompletionSettings {
  return {
    inlineCompletion: parseBoolSetting(
      raw.inlineCompletion,
      COMPLETION_DEFAULTS.inlineCompletion,
    ),
    triggerAfterChars: parsePositiveIntSetting(
      raw.triggerAfterChars,
      COMPLETION_DEFAULTS.triggerAfterChars,
    ),
    excludeFailedInline: parseBoolSetting(
      raw.excludeFailedInline,
      COMPLETION_DEFAULTS.excludeFailedInline,
    ),
    maxInlineSuggestions: parsePositiveIntSetting(
      raw.maxInlineSuggestions,
      COMPLETION_DEFAULTS.maxInlineSuggestions,
    ),
  };
}
