import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import {
  getSetting,
  type SettingDefinition,
  type SettingStorageOptions,
} from "@juanibiapina/pi-extension-settings";

import type { AtuinBackend } from "../shared/settings";
import {
  createNodeDeps,
  inspectAtuinState,
  type AtuinInspectDeps,
} from "../shared/state/inspect";
import { renderAtuinStatusText } from "../shared/state/render";
import { EXTENSION_NAME, type AtuinStateSnapshot } from "../shared/state/types";

const COMMAND_NAME = "atuin";
const STATUS_SUBCOMMAND = "status";

const extensionSettings = [
  {
    id: "backend",
    label: "Backend",
    description:
      "Atuin backend: auto prefers the pinned direct backend; cli shells out to the atuin CLI",
    defaultValue: "auto",
    values: ["auto", "direct", "cli"],
  },
] satisfies SettingDefinition[];

/**
 * Read-only status view shown by `/atuin`. Renders the pre-wrapped status
 * text and closes on Escape, Enter, Space, or `q`.
 */
class AtuinStatusView implements Component {
  constructor(
    private readonly text: string,
    private readonly onClose: () => void,
  ) {}

  render(width: number): readonly string[] {
    return wrapTextWithAnsi(this.text, Math.max(20, width));
  }

  handleInput(data: string): void {
    if (data === "\x1b" || data === "\r" || data === " " || data === "q") {
      this.onClose();
    }
  }

  invalidate(): void {
    // Static view: nothing cached to invalidate.
  }
}

function presentAtuinStatus(
  ctx: Pick<ExtensionCommandContext, "ui">,
  text: string,
): Promise<unknown> {
  return ctx.ui.custom<null>(
    (_tui, _theme, _keybindings, done) =>
      new AtuinStatusView(text, () => done(null)),
    {
      overlay: true,
      overlayOptions: {
        anchor: "center",
        width: "80%",
        maxHeight: "80%",
        margin: 1,
      },
    },
  );
}

export type AtuinSettingReader = (
  extensionName: string,
  settingId: string,
  defaultValue: string,
  options: SettingStorageOptions,
) => string | undefined;

/** DI seam so entrypoint tests never touch the host or the filesystem. */
export interface AtuinAccountExtensionDependencies {
  readSetting?: AtuinSettingReader;
  inspectState?: (backend: AtuinBackend) => AtuinStateSnapshot;
  presentStatus?: (
    ctx: Pick<ExtensionCommandContext, "ui">,
    text: string,
  ) => Promise<unknown>;
  createDeps?: () => AtuinInspectDeps;
}

function resolveBackend(raw: string | undefined): AtuinBackend {
  return raw === "direct" || raw === "cli" ? raw : "auto";
}

async function runAtuinStatus(
  ctx: ExtensionCommandContext,
  dependencies: AtuinAccountExtensionDependencies,
): Promise<void> {
  try {
    const readSetting =
      dependencies.readSetting ??
      ((
        name: string,
        id: string,
        fallback: string,
        options: SettingStorageOptions,
      ) => getSetting(name, id, fallback, options));
    const configured = readSetting(EXTENSION_NAME, "backend", "auto", {
      cwd: ctx.cwd,
    });
    const backend = resolveBackend(configured);

    const snapshot =
      dependencies.inspectState !== undefined
        ? dependencies.inspectState(backend)
        : inspectAtuinState({
            backend,
            deps: (dependencies.createDeps ?? createNodeDeps)(),
          });

    const text = renderAtuinStatusText(snapshot);
    await (dependencies.presentStatus ?? presentAtuinStatus)(ctx, text);
  } catch (error) {
    const message =
      error instanceof Error && error.message.length > 0
        ? error.message
        : "Failed to inspect Atuin state";
    ctx.ui.notify(message, "error");
  }
}

/**
 * Pi extension entrypoint for the Atuin account lifecycle: register, login,
 * logout, key, password, and status surfaces.
 *
 * This ticket wires the `/atuin` status surface; account operations arrive
 * with later tickets. All inspection logic lives in Pi-free modules under
 * `shared/state/`.
 */
export default function piAtuinAccount(
  pi: ExtensionAPI,
  dependencies: AtuinAccountExtensionDependencies = {},
): void {
  pi.events.emit("pi-extension-settings:register", {
    name: EXTENSION_NAME,
    settings: [...extensionSettings],
  });

  pi.registerCommand(COMMAND_NAME, {
    description: "Show Atuin installation and sync status",
    handler: async (args, ctx) => {
      const subcommand = args.trim();
      if (subcommand !== "" && subcommand !== STATUS_SUBCOMMAND) {
        ctx.ui.notify(`Usage: /${COMMAND_NAME} [${STATUS_SUBCOMMAND}]`, "info");
        return;
      }
      await runAtuinStatus(ctx, dependencies);
    },
  });
}
