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

/** Extension settings as consumed by shared implementation modules. */
export interface AtuinExtensionSettings {
  backend: AtuinBackend;
  completion: AtuinCompletionSettings;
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
};
