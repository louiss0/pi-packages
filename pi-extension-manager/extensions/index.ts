import {
  type ExtensionAPI,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { handleExtmgrCommand, runStartupChecks } from "../src/commands";
import { createPiPackageLifecycle } from "../src/core";
import {
  SETTINGS_EXTENSION_NAME,
  SHARED_SETTING_DEFINITIONS,
} from "../src/state";

export default function piExtensionManager(pi: ExtensionAPI): void {
  pi.events.emit("pi-extension-settings:register", {
    name: SETTINGS_EXTENSION_NAME,
    settings: [...SHARED_SETTING_DEFINITIONS],
  });

  const servicesFor = (cwd: string) => {
    const agentDir = getAgentDir();
    return {
      cwd,
      agentDir,
      lifecycle: createPiPackageLifecycle({ cwd, agentDir }),
    };
  };

  pi.registerCommand("extmgr", {
    description:
      "Manage Pi packages and package-manager build approvals (/extmgr help)",
    handler: async (args, ctx) => {
      await handleExtmgrCommand(args, ctx, servicesFor(ctx.cwd));
    },
  });

  pi.on("session_start", (_event, ctx) => {
    const services = servicesFor(ctx.cwd);
    void runStartupChecks(ctx, services).catch(() => {});
  });
}
