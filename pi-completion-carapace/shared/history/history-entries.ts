import type { ShellFamily } from "./shell-profile";

export const SHELL_HISTORY_RAW_ENTRY_LIMIT = 200;

export interface ShellHistoryEntry {
  command: string;
  ordinal: number;
}

export interface ShellHistoryIssue {
  kind: "malformed-entry" | "source-unavailable";
  message: string;
}

export interface ShellHistoryReadResult {
  status: "available" | "unavailable";
  entries: ShellHistoryEntry[];
  issues: ShellHistoryIssue[];
}

export interface ShellHistoryAdapter {
  readonly family: ShellFamily;
  readEntries(): Promise<ShellHistoryReadResult>;
}

export interface NormalizedShellHistoryEntry {
  command: string;
  displayText: string;
}

const PI_COMMAND_PATTERN = /^(?:pi|pi\.exe)(?:\s|$)/i;

export function flattenHistoryCommand(command: string): string {
  return command.trim().replace(/[ \t]*\r?\n[ \t]*/g, " ⏎ ");
}

export function normalizeHistoryEntries(
  entries: ShellHistoryEntry[],
): NormalizedShellHistoryEntry[] {
  const newestRawEntries = [...entries]
    .sort((left, right) => right.ordinal - left.ordinal)
    .slice(0, SHELL_HISTORY_RAW_ENTRY_LIMIT);
  const seenCommands = new Set<string>();
  const normalized: NormalizedShellHistoryEntry[] = [];

  for (const entry of newestRawEntries) {
    const commandKey = entry.command.trim();
    if (
      commandKey.length === 0 ||
      PI_COMMAND_PATTERN.test(commandKey) ||
      seenCommands.has(commandKey)
    ) {
      continue;
    }

    seenCommands.add(commandKey);
    normalized.push({
      command: entry.command,
      displayText: flattenHistoryCommand(entry.command),
    });
  }

  return normalized;
}
