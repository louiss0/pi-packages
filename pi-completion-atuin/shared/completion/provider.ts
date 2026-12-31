/**
 * Pi-free `AutocompleteProvider` implementation for Atuin history inline
 * completion. Mirrors the structural provider contract used by
 * `pi-completion-carapace` (and pi-tui's `AutocompleteProvider`) without
 * importing Pi types, so the whole decision path — end-of-command
 * detection, trigger threshold, ranking, whole-command replacement — is
 * unit-testable.
 *
 * Behavior contract (spec #46 / ticket #53):
 *
 * - Fires only while the cursor sits at the very end of a `!`/`!!` shell
 *   command (`shellCommandEditAtEnd`); everywhere else the provider
 *   delegates to the wrapped base provider unchanged.
 * - Suggests only after `triggerAfterChars` typed command characters
 *   (default 2); below the threshold it returns no suggestions at all —
 *   file completion does not leak into shell-command position.
 * - Suggestions are whole commands ranked by #52's `rankCommands`
 *   (case-sensitive prefix, deduped, cwd-boosted frecency, hard filter
 *   mode), capped at `maxInlineSuggestions` (default 10).
 * - `excludeFailedInline` (default on) maps to the aggregate
 *   `excludeAllFailed` query option.
 * - `applyCompletion` replaces the entire typed command while preserving
 *   leading whitespace and the `!`/`!!` marker verbatim — never
 *   `prefix + selected` concatenation.
 */

import { nowNs as wallClockNowNs, nsFromMs } from "../time";
import type { RankedCommand } from "../history/types";
import type { AtuinCompletionSettings } from "../settings";
import { replaceShellCommand, shellCommandEditAtEnd } from "./shell-command";
import type { CompletionService } from "./service";

/** Structural mirror of pi-tui's `AutocompleteItem`. */
export interface CompletionItem {
  value: string;
  label: string;
  description?: string;
}

/** Structural mirror of pi-tui's `AutocompleteSuggestions`. */
export interface CompletionSuggestions {
  items: CompletionItem[];
  prefix: string;
}

/** Structural mirror of pi-tui's `AutocompleteProvider`. */
export interface CompletionProvider {
  triggerCharacters?: string[];
  getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<CompletionSuggestions | null>;
  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: CompletionItem,
    prefix: string,
  ): { lines: string[]; cursorLine: number; cursorCol: number };
  shouldTriggerFileCompletion?(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
  ): boolean;
}

/** Trigger characters the provider declares to the Pi editor. */
export const ATUIN_INLINE_COMPLETION_TRIGGER_CHARACTERS: string[] = ["!"];

const NANOS_PER_SECOND = 1_000_000_000n;
const SECONDS_PER_MINUTE = 60n;
const MINUTES_PER_HOUR = 60n;
const HOURS_PER_DAY = 24n;

/** Compact "how long ago" label for suggestion descriptions. */
export function relativeAgeLabel(
  lastTimestampNs: bigint,
  nowNs: bigint,
): string {
  const elapsed = nowNs > lastTimestampNs ? nowNs - lastTimestampNs : 0n;
  const seconds = elapsed / NANOS_PER_SECOND;
  if (seconds < SECONDS_PER_MINUTE) {
    return "just now";
  }
  const minutes = seconds / SECONDS_PER_MINUTE;
  if (minutes < MINUTES_PER_HOUR) {
    return `${minutes}m ago`;
  }
  const hours = minutes / MINUTES_PER_HOUR;
  if (hours < HOURS_PER_DAY) {
    return `${hours}h ago`;
  }
  const days = hours / HOURS_PER_DAY;
  return `${days}d ago`;
}

/**
 * One-line description shown next to a suggestion: run count plus the age
 * of the newest run. `nowNs` is injectable for deterministic tests.
 */
export function formatRankedCommandDescription(
  command: RankedCommand,
  nowNs?: bigint,
): string {
  const runs = command.runs;
  const runLabel = runs === 1 ? "1 run" : `${runs} runs`;
  const effectiveNow = nowNs ?? wallClockNowNs();
  return `${runLabel} · ${relativeAgeLabel(command.lastTimestampNs, effectiveNow)}`;
}

export interface AtuinInlineCompletionDeps {
  /**
   * Session service resolved at `session_start`; `undefined` or
   * `status: "unavailable"` means every request delegates to the base
   * provider (no Atuin-backed suggestions).
   */
  service: CompletionService | undefined;
  /**
   * Read the effective completion settings at use time (the entrypoint
   * backs this with the extension settings store).
   */
  getSettings: () => AtuinCompletionSettings;
  /** Clock for suggestion descriptions; defaults to `Date.now`. */
  now?: () => number;
}

export class AtuinInlineCompletionProvider implements CompletionProvider {
  /**
   * `!` joins the editor's trigger characters so typing the shell marker
   * (and the first command characters) auto-opens the suggestion menu.
   */
  readonly triggerCharacters = ATUIN_INLINE_COMPLETION_TRIGGER_CHARACTERS;

  constructor(
    private readonly baseProvider: CompletionProvider,
    private readonly deps: AtuinInlineCompletionDeps,
  ) {}

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<CompletionSuggestions | null> {
    const edit = shellCommandEditAtEnd(lines, cursorLine, cursorCol);
    const settings = this.deps.getSettings();
    const service = this.deps.service;
    if (
      edit === undefined ||
      !settings.inlineCompletion ||
      service?.status !== "ready"
    ) {
      return await this.baseProvider.getSuggestions(
        lines,
        cursorLine,
        cursorCol,
        options,
      );
    }

    // Below the trigger threshold the shell command gets no suggestions —
    // including no file completion leaking into command position.
    if (edit.typedCommand.length < settings.triggerAfterChars) {
      return null;
    }
    if (options.signal.aborted) {
      return null;
    }

    const ranked = service.suggest(edit.typedCommand, {
      limit: settings.maxInlineSuggestions,
      excludeAllFailed: settings.excludeFailedInline,
    });
    if (ranked.length === 0) {
      return null;
    }

    const nowNs = nsFromMs((this.deps.now ?? Date.now)());
    return {
      items: ranked.map((command) => ({
        value: command.command,
        label: command.command,
        description: formatRankedCommandDescription(command, nowNs),
      })),
      prefix: edit.typedCommand,
    };
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: CompletionItem,
    prefix: string,
  ): { lines: string[]; cursorLine: number; cursorCol: number } {
    const edit = shellCommandEditAtEnd(lines, cursorLine, cursorCol);
    const settings = this.deps.getSettings();
    if (
      edit === undefined ||
      !settings.inlineCompletion ||
      this.deps.service?.status !== "ready"
    ) {
      return this.baseProvider.applyCompletion(
        lines,
        cursorLine,
        cursorCol,
        item,
        prefix,
      );
    }

    // Whole-command replacement: everything before `commandStart`
    // (whitespace, `!`/`!!`, separating space) is preserved verbatim; the
    // typed command is swapped for the selected history command.
    const nextText = replaceShellCommand(lines.join("\n"), edit, item.value);
    const nextLines = nextText.split("\n");
    const nextCursorLine = nextLines.length - 1;
    return {
      lines: nextLines,
      cursorLine: nextCursorLine,
      cursorCol: nextLines[nextCursorLine]?.length ?? 0,
    };
  }

  shouldTriggerFileCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
  ): boolean {
    return (
      this.baseProvider.shouldTriggerFileCompletion?.(
        lines,
        cursorLine,
        cursorCol,
      ) ?? true
    );
  }
}
