import { Picker } from "@code-fixer-23/pi-form-components";
import {
  createLocalBashOperations,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateTail,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  getSetting,
  type SettingDefinition,
} from "@juanibiapina/pi-extension-settings";

import { BashHistoryAdapter } from "../shared/history/bash-history";
import {
  EXTENSION_NAME,
  executeHistoryCommand,
  resolveOutputLimitSettings,
  type ArgvCommandExec,
  type HistoryCommandExecutionResult,
} from "../shared/history/command-execution";
import { FishHistoryAdapter } from "../shared/history/fish-history";
import {
  createPlatformLaunchShellDetector,
  type LaunchShellClassification,
} from "../shared/history/launch-shell-detection";
import { NushellHistoryAdapter } from "../shared/history/nushell-history";
import { PowerShellHistoryAdapter } from "../shared/history/powershell-history";
import type { ShellHistoryAdapter } from "../shared/history/history-entries";
import {
  getConfiguredShellProfile,
  resolveShellProfile,
  SHELL_PROFILE_VALUES,
  type ShellExecutionPlan,
  type ShellFamily,
  type ShellProfileResolution,
  type ShellProfileSetting,
} from "../shared/history/shell-profile";
import { runHistoryPicker } from "../shared/history/workflow";
import { ZshHistoryAdapter } from "../shared/history/zsh-history";

export const HISTORY_PICKER_ITEM_LIMIT = 15;

export type PickerTheme = ConstructorParameters<typeof Picker<string>>[2];
export type PickerTui = ConstructorParameters<typeof Picker<string>>[3];

const extensionSettings = [
  {
    id: "shellProfile",
    label: "Shell Profile",
    description:
      "Shell used for history matching and direct execution; auto strictly uses the detected launching shell",
    defaultValue: "auto",
    values: [...SHELL_PROFILE_VALUES],
  },
  {
    id: "maxOutputLines",
    label: "Maximum Output Lines",
    description:
      "Maximum output lines before the full output is written to a temporary file",
    defaultValue: String(DEFAULT_MAX_LINES),
  },
  {
    id: "maxOutputBytes",
    label: "Maximum Output Bytes",
    description:
      "Maximum output bytes before the full output is written to a temporary file",
    defaultValue: String(DEFAULT_MAX_BYTES),
  },
] satisfies SettingDefinition[];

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

export type HistorySettingReader = (
  extensionName: string,
  settingId: string,
  defaultValue: string,
  options: { cwd: string },
) => string;

export interface ShellHistoryExtensionDependencies {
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

function createHistoryShortcutHandler(
  pi: ExtensionAPI,
  dependencies: ShellHistoryExtensionDependencies,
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
          resolveShellProfile(setting, {
            detectLaunchShell,
            execution: {
              createBashOperations: () => createLocalBashOperations(),
            },
          }));
      const createHistoryAdapter =
        dependencies.createHistoryAdapter ?? createShellHistoryAdapter;
      const executeCommand =
        dependencies.executeCommand ??
        ((command, cwd, execution) => {
          const readOutputSetting = (settingId: string, defaultValue: string) =>
            readSetting(EXTENSION_NAME, settingId, defaultValue, { cwd });
          const limits = resolveOutputLimitSettings(
            {
              maxOutputLines: readOutputSetting(
                "maxOutputLines",
                String(DEFAULT_MAX_LINES),
              ),
              maxOutputBytes: readOutputSetting(
                "maxOutputBytes",
                String(DEFAULT_MAX_BYTES),
              ),
            },
            {
              maxOutputLines: DEFAULT_MAX_LINES,
              maxOutputBytes: DEFAULT_MAX_BYTES,
            },
          );
          return executeHistoryCommand(
            { command, cwd, execution, limits },
            { exec, truncateTail },
          );
        });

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
        executeCommand,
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

export default function piShellHistory(
  pi: ExtensionAPI,
  dependencies: ShellHistoryExtensionDependencies = {},
) {
  pi.events.emit("pi-extension-settings:register", {
    name: EXTENSION_NAME,
    settings: [...extensionSettings],
  });

  pi.registerShortcut("ctrl+h", {
    description: "Show recent shell history",
    handler: createHistoryShortcutHandler(pi, dependencies),
  });
}
