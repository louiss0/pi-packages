import type { HistoryCommandExecutionResult } from "./command-execution";
import {
  normalizeHistoryEntries,
  type ShellHistoryReadResult,
} from "./history-entries";
import type {
  ShellExecutionPlan,
  ShellFamily,
  ShellProfileResolution,
  ShellProfileSetting,
} from "./shell-profile";

const SHELL_DISPLAY_NAMES: Record<ShellFamily, string> = {
  bash: "Bash",
  nushell: "Nushell",
  powershell: "PowerShell",
  zsh: "Zsh",
  fish: "Fish",
};

export const SHELL_HISTORY_TITLES: Record<ShellFamily, string> = {
  bash: "Bash History",
  nushell: "Nushell History",
  powershell: "PowerShell History",
  zsh: "Zsh History",
  fish: "Fish History",
};

export function getShellHistoryTitle(family: ShellFamily): string {
  return SHELL_HISTORY_TITLES[family];
}

export interface RunHistoryPickerOptions {
  cwd: string;
  profileSetting: ShellProfileSetting;
  resolveProfile: (
    setting: ShellProfileSetting,
  ) => Promise<ShellProfileResolution>;
  readHistory: (family: ShellFamily) => Promise<ShellHistoryReadResult>;
  presentPicker: (options: {
    items: string[];
    title: string;
  }) => Promise<string | null>;
  executeCommand: (
    command: string,
    cwd: string,
    execution: ShellExecutionPlan,
  ) => Promise<HistoryCommandExecutionResult>;
  notify: (message: string, type: "info" | "warning" | "error") => void;
}

export async function runHistoryPicker(
  options: RunHistoryPickerOptions,
): Promise<HistoryCommandExecutionResult | null> {
  const profile = await options.resolveProfile(options.profileSetting);
  if (profile.status === "unavailable") {
    if (profile.reason === "detection-inconclusive") {
      options.notify(
        "Could not detect the launching shell. Set the shellProfile setting to choose one explicitly.",
        "error",
      );
      return null;
    }

    const shellName = profile.family
      ? `${SHELL_DISPLAY_NAMES[profile.family]} shell`
      : "Shell";
    const detail = profile.detail ? ` (${profile.detail})` : "";
    options.notify(`${shellName} is unavailable${detail}`, "error");
    return null;
  }

  const history = await options.readHistory(profile.family);
  const displayName = SHELL_DISPLAY_NAMES[profile.family];
  if (history.status === "unavailable") {
    const issue =
      history.issues.find((item) => item.kind === "source-unavailable") ??
      history.issues[0];
    options.notify(
      issue?.message ?? `${displayName} history is unavailable`,
      "error",
    );
    return null;
  }

  const entries = normalizeHistoryEntries(history.entries);
  if (entries.length === 0) {
    options.notify(`No ${displayName} history commands found`, "info");
    return null;
  }

  const commandByDisplay = new Map<string, string>();
  for (const entry of entries) {
    if (!commandByDisplay.has(entry.displayText)) {
      commandByDisplay.set(entry.displayText, entry.command);
    }
  }

  const selected = await options.presentPicker({
    items: [...commandByDisplay.keys()],
    title: getShellHistoryTitle(profile.family),
  });
  if (selected === null) {
    return null;
  }

  const command = commandByDisplay.get(selected);
  if (command === undefined) {
    return null;
  }

  const result = await options.executeCommand(
    command,
    options.cwd,
    profile.execution,
  );
  options.notify(result.notification.message, result.notification.type);
  return result;
}
