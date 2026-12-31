/**
 * Pi-free picker row model for Atuin history executions (issue #63).
 *
 * Each row represents ONE recorded execution — never a deduplicated command
 * group — carrying the raw executable command plus the display metadata the
 * spec requires: flattened command text, relative time, cwd, a non-zero exit
 * marker, an agent-authored marker, and the origin hostname when it differs
 * from the current host.
 */

import {
  cmdOriginParts,
  flattenCommandText,
  isAgentAuthored,
} from "../history/entries";
import type { HistoryEntry } from "../history/types";
import { relativeAgeLabel } from "../completion/provider";

/** One picker row: a single history execution plus derived display data. */
export interface PickerRow {
  /** History entry id — the picker's item value. */
  id: string;
  /** Raw executable command text, verbatim (may contain newlines). */
  command: string;
  /** Flattened display text (`⏎` glyphs) — also the fuzzy-search haystack. */
  flattened: string;
  /** Run start, Unix nanoseconds — recency tiebreak + relative label. */
  timestampNs: bigint;
  /** Working directory the command ran in. */
  cwd: string;
  /** Exit code; `-1` is the unknown/running sentinel, not a failure. */
  exit: number;
  /** Upstream `History::is_agent` heuristic result. */
  agentAuthored: boolean;
  /**
   * Host half of the `host:user` command origin when it differs from the
   * current host (case-insensitive, like the `host` filter mode); absent
   * for local rows.
   */
  foreignHost?: string;
  /**
   * Cwd-boosted frecency score of the row's command — the initial-order
   * sort key assigned by `buildPickerCorpus`.
   */
  score: number;
  /** The decoded source row, retained for later picker actions (#64). */
  entry: HistoryEntry;
}

export interface BuildPickerRowOptions {
  /** Current command-origin host (`HistoryQueryContext.host`). */
  host: string;
  /** Cwd-boosted frecency score; defaults to 0. */
  score?: number;
}

/**
 * Build a picker row from a decoded history entry. `foreignHost` compares
 * the host half of the entry's `host:user` origin against the current host
 * case-insensitively — the same folding the `host` filter mode's SQL
 * applies via `lower(hostname)`.
 */
export function buildPickerRow(
  entry: HistoryEntry,
  options: BuildPickerRowOptions,
): PickerRow {
  const originHost = cmdOriginParts(entry.hostname).host;
  const foreignHost =
    originHost.toLowerCase() !== options.host.toLowerCase()
      ? originHost
      : undefined;

  const row: PickerRow = {
    id: entry.id,
    command: entry.command,
    flattened: flattenCommandText(entry.command),
    timestampNs: entry.timestampNs,
    cwd: entry.cwd,
    exit: entry.exit,
    agentAuthored: isAgentAuthored(entry),
    score: options.score ?? 0,
    entry,
  };
  if (foreignHost !== undefined) {
    row.foreignHost = foreignHost;
  }
  return row;
}

/**
 * Display form of a recorded cwd: `~` for the home directory itself and
 * `~/…`/`~\…` beneath it. `caseInsensitive` should be set on platforms with
 * case-insensitive filesystems (Windows); it only affects the prefix
 * comparison, never the emitted text.
 */
export function formatPickerCwd(
  cwd: string,
  homeDir: string | undefined,
  options?: { caseInsensitive?: boolean },
): string {
  if (homeDir === undefined || homeDir.trim() === "") {
    return cwd;
  }
  const home = homeDir.replace(/[\\/]+$/, "");
  if (home === "") {
    return cwd;
  }
  const caseInsensitive =
    options?.caseInsensitive ?? process.platform === "win32";
  const fold = (value: string) =>
    caseInsensitive ? value.toLowerCase() : value;

  if (fold(cwd) === fold(home)) {
    return "~";
  }
  const separator = home.includes("\\") ? "\\" : "/";
  const prefix = `${home}${separator}`;
  if (fold(cwd).startsWith(fold(prefix))) {
    // Slice the ORIGINAL cwd at the home length so casing is preserved.
    return `~${cwd.slice(home.length)}`;
  }
  return cwd;
}

/** Upstream `only_failed` semantics: `exit != 0 AND exit != -1`. */
export function isFailedExit(exit: number): boolean {
  return exit !== 0 && exit !== -1;
}

/**
 * One-line metadata description for a picker row: relative time, cwd, then
 * `✗ exit N` for definitive failures, `agent` for agent-authored rows, and
 * the foreign hostname when the row ran on another machine.
 */
export function formatPickerRowDescription(
  row: PickerRow,
  nowNs: bigint,
  homeDir?: string,
): string {
  const parts = [
    relativeAgeLabel(row.timestampNs, nowNs),
    formatPickerCwd(row.cwd, homeDir),
  ];
  if (isFailedExit(row.exit)) {
    parts.push(`✗ exit ${row.exit}`);
  }
  if (row.agentAuthored) {
    parts.push("agent");
  }
  if (row.foreignHost !== undefined) {
    parts.push(row.foreignHost);
  }
  return parts.join(" · ");
}
