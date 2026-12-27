import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SettingDefinition } from "@juanibiapina/pi-extension-settings";

import {
  BangCommandCompletionProvider,
  CarapaceCommandCatalog,
} from "./carapace-completion";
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
] satisfies SettingDefinition[];

export default function piCompletionCarapace(pi: ExtensionAPI) {
  pi.events.emit("pi-extension-settings:register", {
    name: "pi-completion-carapace",
    settings: [...extensionSettings],
  });

  pi.on("session_start", (_event, ctx) => {
    const commandCatalog = new CarapaceCommandCatalog((command, args) =>
      pi.exec(command, args),
    );
    commandCatalog.prefetch();

    ctx.ui.addAutocompleteProvider(
      (current) => new BangCommandCompletionProvider(current, commandCatalog),
    );
  });
}
