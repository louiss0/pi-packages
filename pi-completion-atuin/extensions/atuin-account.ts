import { MaskedInput, type FormTheme } from "@code-fixer-23/pi-form-components";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  Text,
  wrapTextWithAnsi,
  type Component,
} from "@earendil-works/pi-tui";
import {
  getSetting,
  type SettingDefinition,
  type SettingStorageOptions,
} from "@juanibiapina/pi-extension-settings";

import { AtuinAccountError } from "../shared/account/errors";
import {
  runLogin,
  type LoginOptions,
  type LoginResult,
} from "../shared/account/login-dispatch";
import type { AtuinLoginDeps, LoginPrompts } from "../shared/account/login";
import {
  createNodeLoginDeps,
  type NodeLoginDepsInput,
} from "../shared/account/node-deps";
import {
  ATUIN_EXTENSION_SETTING_DEFINITIONS,
  type AtuinBackend,
} from "../shared/settings";
import {
  createNodeDeps,
  inspectAtuinState,
  type AtuinInspectDeps,
} from "../shared/state/inspect";
import { renderAtuinStatusText } from "../shared/state/render";
import { EXTENSION_NAME, type AtuinStateSnapshot } from "../shared/state/types";

const COMMAND_NAME = "atuin";
const LOGIN_COMMAND_NAME = "atuin:login";
const STATUS_SUBCOMMAND = "status";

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

// ---------------------------------------------------------------------------
// /atuin:login — masked secret entry + Pi UI prompt adapter
// ---------------------------------------------------------------------------

/**
 * Single-secret overlay: a labelled {@link MaskedInput} that never echoes the
 * value while typing. Enter submits the raw string (empty allowed — the
 * orchestrator decides what blank means); Escape cancels with `undefined`.
 */
class MaskedSecretView extends Container {
  private readonly masked: MaskedInput;
  private readonly finish: (result: string | undefined) => void;

  constructor(
    title: string,
    helpText: string | undefined,
    theme: Theme,
    done: (result: string | undefined) => void,
  ) {
    super();
    const formTheme: FormTheme = {
      fg: (color, text) => theme.fg(color, text),
    };
    if (helpText !== undefined && helpText !== "") {
      this.addChild(new Text(theme.fg("muted", helpText), 0, 0));
    }
    this.masked = new MaskedInput(title, formTheme, "");
    this.masked.setFocused(true);
    this.addChild(this.masked);
    this.finish = done;
  }

  handleInput(data: string): void {
    if (data === "\x1b") {
      this.finish(undefined);
      return;
    }
    if (data === "\r" || data === "\n") {
      this.finish(this.masked.value);
      return;
    }
    this.masked.handleInput(data);
  }

  override invalidate(): void {
    super.invalidate();
    this.masked.invalidate();
  }
}

const SECRET_OVERLAY_OPTIONS = {
  overlay: true,
  overlayOptions: {
    anchor: "center",
    width: "70%",
    maxHeight: "50%",
    margin: 1,
  },
} as const;

async function promptMaskedSecret(
  ctx: ExtensionCommandContext,
  input: { title: string; helpText?: string; allowEmpty: boolean },
): Promise<string | undefined> {
  // MaskedInput is a TUI component; RPC/print modes get a clean cancel.
  if (ctx.mode !== "tui") {
    ctx.ui.notify(
      "secure entry requires the interactive TUI — /atuin:login is unavailable in this mode",
      "error",
    );
    return undefined;
  }
  for (;;) {
    const value = await ctx.ui.custom<string | undefined>(
      (_tui, theme, _keybindings, done) =>
        new MaskedSecretView(input.title, input.helpText, theme, done),
      SECRET_OVERLAY_OPTIONS,
    );
    if (value === undefined) return undefined;
    if (input.allowEmpty || value.trim() !== "") return value;
    ctx.ui.notify(
      "a value is required — try again or press Esc to cancel",
      "warning",
    );
  }
}

/** Adapt `ctx.ui` to the Pi-free {@link LoginPrompts} contract. */
function createUiLoginPrompts(ctx: ExtensionCommandContext): LoginPrompts {
  return {
    notify: (message, level) => ctx.ui.notify(message, level),
    text: ({ title, placeholder }) => ctx.ui.input(title, placeholder),
    select: async ({ title, options }) => {
      // `ui.select` returns the chosen label; map it back to the option value.
      const picked = await ctx.ui.select(
        title,
        options.map((option) => option.label),
      );
      if (picked === undefined) return undefined;
      return options.find((option) => option.label === picked)?.value;
    },
    secret: (input) => promptMaskedSecret(ctx, input),
  };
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
  /** Login orchestrator; defaults to the protocol-dispatching `runLogin`. */
  runLogin?: (
    deps: AtuinLoginDeps,
    options: LoginOptions,
  ) => Promise<LoginResult>;
  /** Login dependency factory; defaults to `createNodeLoginDeps`. */
  createLoginDeps?: (input: NodeLoginDepsInput) => AtuinLoginDeps;
  /** State inspection for login; defaults to direct inspection at `ctx.cwd`. */
  inspectLoginState?: (backend: AtuinBackend) => AtuinStateSnapshot;
}

function resolveBackend(raw: string | undefined): AtuinBackend {
  return raw === "direct" || raw === "cli" ? raw : "auto";
}

function readConfiguredBackend(
  ctx: ExtensionCommandContext,
  dependencies: AtuinAccountExtensionDependencies,
): AtuinBackend {
  const readSetting =
    dependencies.readSetting ??
    ((
      name: string,
      id: string,
      fallback: string,
      options: SettingStorageOptions,
    ) => getSetting(name, id, fallback, options));
  return resolveBackend(
    readSetting(EXTENSION_NAME, "backend", "auto", { cwd: ctx.cwd }),
  );
}

async function runAtuinStatus(
  ctx: ExtensionCommandContext,
  dependencies: AtuinAccountExtensionDependencies,
): Promise<void> {
  try {
    const backend = readConfiguredBackend(ctx, dependencies);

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
 * Parse `/atuin:login` arguments: an optional leading `hub`/`legacy`
 * keyword selects the protocol explicitly; the remainder is the server
 * address. Bare `/atuin:login` leaves both to the wizard.
 */
function parseLoginArgs(args: string): LoginOptions {
  const tokens = args
    .trim()
    .split(/\s+/)
    .filter((t) => t !== "");
  if (tokens.length === 0) return {};
  const first = tokens[0]!.toLowerCase();
  if (first === "hub" || first === "legacy") {
    const rest = tokens.slice(1).join(" ").trim();
    return rest === ""
      ? { protocolHint: first }
      : { protocolHint: first, addressArg: rest };
  }
  return { addressArg: tokens.join(" ").trim() };
}

function loginResultMessage(result: LoginResult): string {
  const verified =
    result.keyVerified === "remote"
      ? "verified against remote data"
      : "remote verification unavailable (network) — sync may fail until connectivity returns";
  const configNote = result.configChanged ? "; config.toml updated" : "";
  const methodNote =
    result.protocol === "hub" ? ` via ${result.authMethod}` : "";
  return (
    `Logged in to ${result.server} (${result.protocol}${methodNote}): ` +
    `key ${result.key}, ${verified}${configNote}`
  );
}

async function runAtuinLogin(
  args: string,
  ctx: ExtensionCommandContext,
  dependencies: AtuinAccountExtensionDependencies,
): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify(
      `/${LOGIN_COMMAND_NAME} requires an interactive session`,
      "error",
    );
    return;
  }
  const options = parseLoginArgs(args);

  try {
    const backend = readConfiguredBackend(ctx, dependencies);
    const inspectState =
      dependencies.inspectLoginState ??
      (() => {
        const inspectDeps = createNodeDeps({ cwd: ctx.cwd });
        return inspectAtuinState({ backend, deps: inspectDeps });
      });
    const deps = (dependencies.createLoginDeps ?? createNodeLoginDeps)({
      prompts: createUiLoginPrompts(ctx),
      inspectState: () => inspectState(backend),
      overrides: {
        ...(ctx.signal !== undefined ? { cancelSignal: ctx.signal } : {}),
      },
    });
    const result = await (dependencies.runLogin ?? runLogin)(deps, options);
    ctx.ui.notify(loginResultMessage(result), "info");
  } catch (error) {
    if (error instanceof AtuinAccountError) {
      ctx.ui.notify(
        error.message,
        error.code === "account.cancelled" ? "info" : "error",
      );
      return;
    }
    ctx.ui.notify(
      error instanceof Error && error.message.length > 0
        ? error.message
        : "Atuin login failed",
      "error",
    );
  }
}

/**
 * Pi extension entrypoint for the Atuin account lifecycle: register, login,
 * logout, key, password, and status surfaces.
 *
 * This ticket wires the `/atuin` status surface and `/atuin:login` legacy
 * login; the remaining account operations arrive with later tickets. All
 * inspection and orchestration logic lives in Pi-free modules under
 * `shared/`.
 */
export default function piAtuinAccount(
  pi: ExtensionAPI,
  dependencies: AtuinAccountExtensionDependencies = {},
): void {
  // The settings registry overwrites per extension name, so every
  // entrypoint emits the complete shared list — a partial list would drop
  // the completion settings from the settings UI.
  pi.events.emit("pi-extension-settings:register", {
    name: EXTENSION_NAME,
    settings: [...ATUIN_EXTENSION_SETTING_DEFINITIONS] as SettingDefinition[],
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

  pi.registerCommand(LOGIN_COMMAND_NAME, {
    description:
      "Log in to an Atuin sync server (legacy or Hub; optional 'hub'/'legacy' keyword and server URL)",
    handler: async (args, ctx) => {
      await runAtuinLogin(args, ctx, dependencies);
    },
  });
}
