import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  BangCommandCompletionProvider,
  CarapaceCommandCatalog,
} from "./carapace-completion";

export default function piCompletionCarapace(pi: ExtensionAPI) {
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
