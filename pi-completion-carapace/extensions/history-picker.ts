import { Picker } from "@code-fixer-23/pi-form-components";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getSetting } from "@juanibiapina/pi-extension-settings";

import { BashHistoryAdapter } from "./bash-history";
import {
  executeHistoryCommand,
  type ArgvCommandExec,
  type HistoryCommandExecutionResult,
} from "./command-execution";
import { FishHistoryAdapter } from "./fish-history";
import {
  createPlatformLaunchShellDetector,
  type LaunchShellClassification,
} from "./launch-shell-detection";
import { NushellHistoryAdapter } from "./nushell-history";
import { PowerShellHistoryAdapter } from "./powershell-history";
import {
  normalizeHistoryEntries,
  type ShellHistoryAdapter,
  type ShellHistoryReadResult,
} from "./shell-history";
import {
  getConfiguredShellProfile,
  resolveShellProfile,
  type ShellExecutionPlan,
  type ShellFamily,
  type ShellProfileResolution,
  type ShellProfileSetting,
} from "./shell-profile";
import { ZshHistoryAdapter } from "./zsh-history";

export const HISTORY_PICKER_ITEM_LIMIT = 15;

export type PickerTheme = ConstructorParameters<typeof Picker<string>>[2];
export type PickerTui = ConstructorParameters<typeof Picker<string>>[3];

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

export interface ShellHistoryPickerOptions {
  items: string[];
  title: string;
  itemLimit?: number;
}

export class ShellHistoryPicker extends Picker<string> {
  constructor(
    options: ShellHistoryPickerOptions,
    theme: PickerTheme,
    tui: PickerTui,
    done: (value: string | null) => void,
  ) {
    super(
      "history",
      {
        items: options.items,
        title: options.title,
        itemLimit: options.itemLimit ?? HISTORY_PICKER_ITEM_LIMIT,
      },
      theme,
      tui,
      done,
    );
  }
}

export function presentShellHistoryPicker(
  ctx: Pick<ExtensionContext, "ui">,
  options: { items: string[]; title: string },
): Promise<string | null> {
  return ctx.ui.custom<string | null>(
    (tui, theme, _keybindings, done) =>
      new ShellHistoryPicker(options, theme, tui, done),
    {
      overlay: true,
      overlayOptions: {
        anchor: "center",
        width: "70%",
      },
    },
  );
}

export function createShellHistoryAdapter(
  family: ShellFamily,
  exec: ArgvCommandExec,
): ShellHistoryAdapter {
  switch (family) {
    case "bash":
      return new BashHistoryAdapter();
    case "zsh":
      return new ZshHistoryAdapter();
    case "fish":
      return new FishHistoryAdapter();
    case "nushell":
      return new NushellHistoryAdapter({
        exec: (command, args) => exec(command, args),
      });
    case "powershell":
      return new PowerShellHistoryAdapter();
  }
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

export type HistorySettingReader = (
  extensionName: string,
  settingId: string,
  defaultValue: string,
  options: { cwd: string },
) => string;

export interface HistoryShortcutDependencies {
  detectLaunchShell?: () => Promise<LaunchShellClassification>;
  readSetting?: HistorySettingReader;
  resolveProfile?: (
    setting: ShellProfileSetting,
  ) => Promise<ShellProfileResolution>;
  createHistoryAdapter?: (
    family: ShellFamily,
    exec: ArgvCommandExec,
  ) => ShellHistoryAdapter;
  presentPicker?: (
    ctx: ExtensionContext,
    options: { items: string[]; title: string },
  ) => Promise<string | null>;
  executeCommand?: (
    command: string,
    cwd: string,
    execution: ShellExecutionPlan,
  ) => Promise<HistoryCommandExecutionResult>;
}

export function createHistoryShortcutHandler(
  pi: ExtensionAPI,
  dependencies: HistoryShortcutDependencies = {},
): (ctx: ExtensionContext) => Promise<void> {
  const detectLaunchShell =
    dependencies.detectLaunchShell ?? createPlatformLaunchShellDetector();
  const exec: ArgvCommandExec = (command, args, options) =>
    options === undefined
      ? pi.exec(command, args)
      : pi.exec(command, args, options);

  return async (ctx: ExtensionContext): Promise<void> => {
    try {
      const readSetting = dependencies.readSetting ?? getSetting;
      const profileSetting = getConfiguredShellProfile(
        (extensionName, settingId, defaultValue) =>
          readSetting(extensionName, settingId, defaultValue, {
            cwd: ctx.cwd,
          }),
      );
      const resolveProfile =
        dependencies.resolveProfile ??
        ((setting: ShellProfileSetting) =>
          resolveShellProfile(setting, { detectLaunchShell }));
      const createHistoryAdapter =
        dependencies.createHistoryAdapter ?? createShellHistoryAdapter;

      await runHistoryPicker({
        cwd: ctx.cwd,
        profileSetting,
        resolveProfile,
        readHistory: async (family) =>
          createHistoryAdapter(family, exec).readEntries(),
        presentPicker: (options) =>
          dependencies.presentPicker
            ? dependencies.presentPicker(ctx, options)
            : presentShellHistoryPicker(ctx, options),
        executeCommand:
          dependencies.executeCommand ??
          ((command, cwd, execution) =>
            executeHistoryCommand({ command, cwd, execution }, { exec })),
        notify: (message, type) => ctx.ui.notify(message, type),
      });
    } catch (error) {
      const message =
        error instanceof Error && error.message.length > 0
          ? error.message
          : "Failed to open shell history";
      ctx.ui.notify(message, "error");
    }
  };
}
