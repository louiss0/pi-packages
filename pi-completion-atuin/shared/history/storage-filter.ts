/**
 * Port of upstream's history storage filters
 * (`vendor/atuin/v18.30.0/crates/atuin-client/src/history.rs`
 * `prepare_for_storage_with`/`should_save_with`/
 * `normalize_command_for_storage_with`, plus the `store_failed` end-history
 * check in `crates/atuin/src/command/client/history.rs`), evaluated through
 * `rregex`.
 *
 * `createHistoryEntryFilter` compiles the user's `history_filter` /
 * `cwd_filter` regex sources up front and rejects invalid ones — upstream
 * builds a `RegexSet` at settings load, so a bad pattern is a config error,
 * never a silently-ignored filter.
 *
 * Reporting safety: drop decisions carry only an enum `reason` — never the
 * command, cwd, or pattern text — so a filtered secret cannot leak through
 * logs or diagnostics.
 */

import { RRegex } from "rregex";

import { containsSecret } from "../secrets/detectors";
import type { AtuinHistoryFilterSettings } from "../settings";

export type HistoryEntryFilterSettings = AtuinHistoryFilterSettings;

/** Why an entry was dropped; safe to log (never carries user text). */
export type HistoryDropReason =
  | "nul-byte"
  | "leading-space"
  | "empty-command"
  | "history-filter"
  | "cwd-filter"
  | "secret"
  | "failed-command";

export interface HistoryEntryEvaluation {
  /** Whether the entry should be stored. */
  store: boolean;
  /** Why it was dropped, or `null` when stored. */
  reason: HistoryDropReason | null;
  /**
   * The normalized command to store, or `null` when dropped. Normalization
   * is upstream `normalize_command_for_storage`: unescaped trailing spaces
   * and tabs are stripped when `stripTrailingWhitespace` is on.
   */
  command: string | null;
}

export interface HistoryEntryFilter {
  evaluate(entry: {
    command: string;
    cwd: string;
    /** Exit code when known; the `store_failed` check is skipped when absent. */
    exit?: number;
  }): HistoryEntryEvaluation;
  /** Non-sensitive filter state for diagnostics; never includes pattern text. */
  describe(): {
    secretsFilter: "on" | "off";
    historyFilterCount: number;
    cwdFilterCount: number;
    storeFailed: boolean;
    stripTrailingWhitespace: boolean;
  };
}

export type CreateHistoryEntryFilterResult =
  | { ok: true; filter: HistoryEntryFilter }
  | { ok: false; error: string };

/**
 * Upstream `normalize_command_for_storage_with`: strip unescaped trailing
 * spaces and tabs. A trailing run of backslashes with odd parity escapes the
 * final whitespace, so the command is kept verbatim.
 */
export function normalizeCommandForStorage(
  command: string,
  stripTrailingWhitespace: boolean,
): string {
  if (!stripTrailingWhitespace) return command;

  const trimmed = command.replace(/[ \t]+$/, "");
  if (trimmed === command) return command;

  let backslashes = 0;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    if (trimmed.charCodeAt(i) !== 0x5c /* \\ */) break;
    backslashes++;
  }
  return backslashes % 2 === 1 ? command : trimmed;
}

function compileAll(
  sources: readonly string[],
  setting: string,
): { ok: true; regexes: RRegex[] } | { ok: false; error: string } {
  const regexes: RRegex[] = [];
  for (const [index, source] of sources.entries()) {
    try {
      regexes.push(new RRegex(source));
    } catch (error) {
      // Report the position, not the pattern text: filter reporting must
      // never surface pattern contents.
      return {
        ok: false,
        error: `invalid ${setting} regex at index ${index}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }
  return { ok: true, regexes };
}

/**
 * Build the storage filter for one settings snapshot. Returns `ok: false`
 * with a descriptive error when a `history_filter` or `cwd_filter` source is
 * not a valid Rust `regex` pattern.
 */
export function createHistoryEntryFilter(
  settings: HistoryEntryFilterSettings,
): CreateHistoryEntryFilterResult {
  const history = compileAll(settings.historyFilter, "history_filter");
  if (!history.ok) return history;
  const cwd = compileAll(settings.cwdFilter, "cwd_filter");
  if (!cwd.ok) return cwd;

  const historyRegexes = history.regexes;
  const cwdRegexes = cwd.regexes;
  const { secretsFilter, stripTrailingWhitespace, storeFailed } = settings;

  const drop = (reason: HistoryDropReason): HistoryEntryEvaluation => ({
    store: false,
    reason,
    command: null,
  });

  const filter: HistoryEntryFilter = {
    evaluate({ command, cwd, exit }) {
      // Upstream `prepare_for_storage_with`: normalize first, then the NUL
      // check, then `should_save_with` on the normalized command.
      const normalized = normalizeCommandForStorage(
        command,
        stripTrailingWhitespace,
      );

      // A command containing a NUL byte could never have been executed by a
      // shell (argv entries are C strings); drop it rather than committing
      // garbage to history.
      if (normalized.includes("\0")) return drop("nul-byte");

      // `should_save_with`, in upstream check order.
      if (normalized.startsWith(" ")) return drop("leading-space");
      if (normalized.length === 0) return drop("empty-command");
      if (historyRegexes.some((re) => re.isMatch(normalized))) {
        return drop("history-filter");
      }
      if (cwdRegexes.some((re) => re.isMatch(cwd))) return drop("cwd-filter");
      if (secretsFilter && containsSecret(normalized)) return drop("secret");

      // `store_failed` is applied when the command ends upstream; a non-zero
      // exit drops the entry only when the setting is off. An unknown exit
      // (still running, or a caller that doesn't track it) is not a failure.
      if (!storeFailed && exit !== undefined && exit !== 0) {
        return drop("failed-command");
      }

      return { store: true, reason: null, command: normalized };
    },

    describe() {
      return {
        secretsFilter: secretsFilter ? "on" : "off",
        historyFilterCount: historyRegexes.length,
        cwdFilterCount: cwdRegexes.length,
        storeFailed,
        stripTrailingWhitespace,
      };
    },
  };

  return { ok: true, filter };
}
