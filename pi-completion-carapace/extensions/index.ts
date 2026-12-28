import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import type { SettingDefinition } from "@juanibiapina/pi-extension-settings";

import {
  BangCommandCompletionProvider,
  CarapaceCommandCatalog,
  createCarapaceExec,
} from "./carapace-completion";
import { createHistoryShortcutHandler } from "./history-picker";
import { SHELL_PROFILE_VALUES } from "./shell-profile";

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

export default function piCompletionCarapace(pi: ExtensionAPI) {
  pi.events.emit("pi-extension-settings:register", {
    name: "pi-completion-carapace",
    settings: [...extensionSettings],
  });

  pi.registerShortcut("ctrl+h", {
    description: "Show recent shell history",
    handler: createHistoryShortcutHandler(pi),
  });

  pi.on("session_start", (_event, ctx) => {
    const carapaceExec = createCarapaceExec((command, args, options) =>
      options === undefined
        ? pi.exec(command, args)
        : pi.exec(command, args, options),
    );
    const commandCatalog = new CarapaceCommandCatalog(carapaceExec);
    commandCatalog.prefetch();

    ctx.ui.addAutocompleteProvider(
      (current) =>
        new BangCommandCompletionProvider(
          current,
          commandCatalog,
          carapaceExec,
          { cwd: ctx.cwd },
        ),
    );
  });
}
