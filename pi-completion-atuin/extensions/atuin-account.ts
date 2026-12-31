import { MaskedInput, type FormTheme } from "@code-fixer-23/pi-form-components";
import {
  copyToClipboard,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  Text,
  wrapTextWithAnsi,
  type Component,
  type TUI,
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
  resolveKeyDisplay,
  type AtuinKeyDisplayResolution,
  type AtuinKeyMaterial,
  type KeyDisplayDeps,
} from "../shared/account/key-display";
import {
  runAtuinLogout,
  type AtuinLogoutDeps,
  type AtuinLogoutResult,
} from "../shared/account/logout";
import {
  runPasswordChange,
  type PasswordChangeResult,
} from "../shared/account/password";
import {
  runRegister,
  type RegisterOptions,
  type RegisterResult,
} from "../shared/account/register-dispatch";
import {
  createNodeLoginDeps,
  createNodeLogoutDeps,
  type NodeLoginDepsInput,
  type NodeLogoutDepsInput,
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
const REGISTER_COMMAND_NAME = "atuin:register";
const LOGOUT_COMMAND_NAME = "atuin:logout";
const KEY_COMMAND_NAME = "atuin:key";
const PASSWORD_COMMAND_NAME = "atuin:password";
const STATUS_SUBCOMMAND = "status";

/**
 * One context-sensitive action row in the `/atuin` view. Actions mirror the
 * slash commands this entrypoint owns; sync and history stay on their own
 * command/shortcut surfaces.
 */
export interface AtuinStatusAction {
  /** Single-key shortcut handled by the view. */
  key: string;
  /** Menu label shown to the user. */
  label: string;
  /** Slash command this action mirrors. */
  command: string;
}

/**
 * Read-only status view shown by `/atuin`: concise status text on top and
 * the context-sensitive action list below. Escape, Enter, Space, or `q`
 * closes; an action key resolves the view with that key.
 */
class AtuinStatusView implements Component {
  constructor(
    private readonly text: string,
    private readonly actions: readonly AtuinStatusAction[],
    private readonly done: (result: string | null) => void,
  ) {}

  render(width: number): readonly string[] {
    const inner = Math.max(20, width);
    const lines: string[] = [...wrapTextWithAnsi(this.text, inner)];
    lines.push("");
    lines.push("Actions:");
    for (const action of this.actions) {
      lines.push(`  ${action.key}  ${action.label} — ${action.command}`);
    }
    lines.push("");
    lines.push(
      "  also: /atuin:sync · /atuin:history · alt+h — slash commands stay the direct interface",
    );
    lines.push("  Esc/q close");
    return lines;
  }

  handleInput(data: string): void {
    const action = this.actions.find((candidate) => candidate.key === data);
    if (action !== undefined) {
      this.done(action.key);
      return;
    }
    if (data === "\x1b" || data === "\r" || data === " " || data === "q") {
      this.done(null);
    }
  }

  invalidate(): void {
    // Static view: nothing cached to invalidate.
  }
}

function presentAtuinStatus(
  ctx: Pick<ExtensionCommandContext, "ui">,
  text: string,
  actions: readonly AtuinStatusAction[],
): Promise<string | null> {
  return ctx.ui.custom<string | null>(
    (_tui, _theme, _keybindings, done) =>
      new AtuinStatusView(text, actions, done),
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

// ---------------------------------------------------------------------------
// /atuin:key — masked encryption-key overlay
// ---------------------------------------------------------------------------

/** Everything the overlay needs; carries secrets, never log or notify it. */
export interface AtuinKeyOverlayInput {
  material: AtuinKeyMaterial;
  source: AtuinKeyDisplayResolution["source"];
  envOverride: boolean;
  keyPath: string;
}

export type AtuinKeyEncoding = "mnemonic" | "base64";

/**
 * Mask secret material for display: every non-whitespace character becomes a
 * bullet. Whitespace is preserved so a mnemonic keeps its word count — the
 * word identities themselves are never shown until explicit reveal.
 */
function maskSecretText(text: string): string {
  return text.replace(/[^\s]/g, "•");
}

/**
 * Masked key viewer: mnemonic by default with a base64 toggle, explicit
 * reveal, and clipboard copy through Pi's `copyToClipboard`. Copy failures
 * surface as an in-overlay status and never dismiss the view; secrets are
 * never written to notifications or the transcript.
 */
class AtuinKeyView implements Component {
  private encoding: AtuinKeyEncoding = "mnemonic";
  private revealed = false;
  private status: { text: string; error: boolean } | undefined;
  private copyInFlight = false;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly input: AtuinKeyOverlayInput,
    private readonly copy: (text: string) => Promise<void>,
    private readonly done: (result: null) => void,
  ) {}

  private secretText(): string {
    return this.encoding === "mnemonic"
      ? this.input.material.mnemonic
      : this.input.material.base64;
  }

  private sourceLine(): string {
    return this.input.source === "key-file"
      ? `key file (${this.input.keyPath})`
      : "ATUIN_ENCRYPTION_KEY";
  }

  render(width: number): readonly string[] {
    const inner = Math.max(20, width - 4);
    const lines: string[] = [];
    lines.push(this.theme.fg("accent", "Atuin encryption key"));
    lines.push("");
    lines.push(this.theme.fg("muted", `Source: ${this.sourceLine()}`));
    if (this.input.envOverride) {
      lines.push(
        this.theme.fg(
          "warning",
          "ATUIN_ENCRYPTION_KEY is set but ignored — the stored key file takes precedence",
        ),
      );
    }
    lines.push("");
    const active = this.encoding;
    const inactive = this.encoding === "mnemonic" ? "base64" : "mnemonic";
    lines.push(
      `${this.theme.fg("accent", `[${active}]`)} ${this.theme.fg("muted", inactive)}`,
    );
    const shown = this.revealed
      ? this.secretText()
      : maskSecretText(this.secretText());
    for (const line of wrapTextWithAnsi(shown, inner)) {
      lines.push(`  ${line}`);
    }
    if (this.status !== undefined) {
      lines.push("");
      lines.push(
        this.theme.fg(
          this.status.error ? "error" : "success",
          this.status.text,
        ),
      );
    }
    lines.push("");
    lines.push(
      this.theme.fg(
        "muted",
        "b toggle format · r reveal · c copy · Esc/q close",
      ),
    );
    return lines;
  }

  handleInput(data: string): void {
    if (data === "\x1b" || data === "q" || data === "Q") {
      this.done(null);
      return;
    }
    if (data === "b" || data === "B") {
      this.encoding = this.encoding === "mnemonic" ? "base64" : "mnemonic";
      this.status = undefined;
      return;
    }
    if (data === "r" || data === "R") {
      this.revealed = !this.revealed;
      return;
    }
    if (data === "c" || data === "C") {
      this.copyCurrent();
    }
  }

  private copyCurrent(): void {
    if (this.copyInFlight) return;
    this.copyInFlight = true;
    const label = this.encoding;
    this.copy(this.secretText())
      .then(() => {
        this.status = {
          text: `copied ${label} to the clipboard`,
          error: false,
        };
      })
      .catch((error: unknown) => {
        const detail =
          error instanceof Error && error.message.length > 0
            ? `: ${error.message}`
            : "";
        // Copy failures stay in the overlay — the secret remains masked.
        this.status = {
          text: `copy failed${detail} — nothing was copied`,
          error: true,
        };
      })
      .finally(() => {
        this.copyInFlight = false;
        this.tui.requestRender();
      });
  }

  invalidate(): void {
    // Stateless render: nothing cached to invalidate.
  }
}

const KEY_OVERLAY_OPTIONS = {
  overlay: true,
  overlayOptions: {
    anchor: "center",
    width: "80%",
    maxHeight: "80%",
    margin: 1,
  },
} as const;

function presentAtuinKey(
  ctx: ExtensionCommandContext,
  input: AtuinKeyOverlayInput,
  copy: (text: string) => Promise<void>,
): Promise<unknown> {
  return ctx.ui.custom<null>(
    (tui, theme, _keybindings, done) =>
      new AtuinKeyView(tui, theme, input, copy, () => done(null)),
    KEY_OVERLAY_OPTIONS,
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
    actions: readonly AtuinStatusAction[],
  ) => Promise<string | null>;
  createDeps?: () => AtuinInspectDeps;
  /** Login orchestrator; defaults to the protocol-dispatching `runLogin`. */
  runLogin?: (
    deps: AtuinLoginDeps,
    options: LoginOptions,
  ) => Promise<LoginResult>;
  /** Registration orchestrator; defaults to the protocol-dispatching
   *  `runRegister` (Hub browser sign-up / direct API, or legacy). */
  runRegister?: (
    deps: AtuinLoginDeps,
    options: RegisterOptions,
  ) => Promise<RegisterResult>;
  /** Login dependency factory; defaults to `createNodeLoginDeps`. */
  createLoginDeps?: (input: NodeLoginDepsInput) => AtuinLoginDeps;
  /** State inspection for login/register/logout/key; defaults to direct
   *  inspection at `ctx.cwd`. */
  inspectLoginState?: (backend: AtuinBackend) => AtuinStateSnapshot;
  /** Logout orchestrator; defaults to the real `runAtuinLogout`. */
  runLogout?: (deps: AtuinLogoutDeps) => Promise<AtuinLogoutResult>;
  /** Password-change orchestrator; defaults to the real
   *  `runPasswordChange`. */
  runPasswordChange?: (deps: AtuinLoginDeps) => Promise<PasswordChangeResult>;
  /** Logout dependency factory; defaults to `createNodeLogoutDeps`. */
  createLogoutDeps?: (input: NodeLogoutDepsInput) => AtuinLogoutDeps;
  /** Key resolution for `/atuin:key`; defaults to `resolveKeyDisplay` over
   *  `keyDisplayDeps`. */
  resolveKey?: (snapshot: AtuinStateSnapshot) => AtuinKeyDisplayResolution;
  /** FS/env surface for the default key resolution. */
  keyDisplayDeps?: KeyDisplayDeps;
  /** Key overlay presenter; defaults to the real masked `AtuinKeyView`. */
  presentKey?: (
    ctx: ExtensionCommandContext,
    input: AtuinKeyOverlayInput,
    copy: (text: string) => Promise<void>,
  ) => Promise<unknown>;
  /** Clipboard sink for the key overlay; defaults to Pi's `copyToClipboard`. */
  copyKey?: (text: string) => Promise<void>;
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

/**
 * Context-sensitive `/atuin` actions: logged-out users get the entry
 * points (login/register); logged-in users get account management
 * (key/password/logout — the "menu action" for password change). Sync and
 * history stay on their own entrypoint's command/shortcut surfaces.
 */
function statusActions(snapshot: AtuinStateSnapshot): AtuinStatusAction[] {
  if (!snapshot.auth.loggedIn) {
    return [
      { key: "l", label: "Log in to a sync server", command: "/atuin:login" },
      {
        key: "r",
        label: "Register a new account",
        command: "/atuin:register",
      },
    ];
  }
  return [
    {
      key: "k",
      label: "Show encryption key (masked)",
      command: "/atuin:key",
    },
    {
      key: "p",
      label: "Change account password",
      command: "/atuin:password",
    },
    { key: "o", label: "Log out (destructive)", command: "/atuin:logout" },
  ];
}

/** Dispatch a `/atuin` view action to the same runner its command uses. */
async function runStatusAction(
  key: string,
  ctx: ExtensionCommandContext,
  dependencies: AtuinAccountExtensionDependencies,
): Promise<void> {
  switch (key) {
    case "l":
      return runAtuinLogin("", ctx, dependencies);
    case "r":
      return runAtuinRegister("", ctx, dependencies);
    case "k":
      return runAtuinKey(ctx, dependencies);
    case "p":
      return runAtuinPassword(ctx, dependencies);
    case "o":
      return runAtuinLogoutCommand(ctx, dependencies);
    default:
      return;
  }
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
    const chosen = await (
      dependencies.presentStatus ?? presentAtuinStatus
    )(ctx, text, statusActions(snapshot));
    if (typeof chosen === "string") {
      await runStatusAction(chosen, ctx, dependencies);
    }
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

function registerResultMessage(result: RegisterResult): string {
  const verified =
    result.keyVerified === "remote"
      ? "verified against remote data"
      : "remote verification unavailable (network) — sync may fail until connectivity returns";
  const configNote = result.configChanged ? "; config.toml updated" : "";
  const methodNote =
    result.protocol === "hub" ? ` via ${result.registerMethod}` : "";
  return (
    `Registered on ${result.server} (${result.protocol}${methodNote}): ` +
    `key ${result.key}, ${verified}${configNote}`
  );
}

/** Shared state inspector for the account commands (login, register,
 *  logout, key). Defaults to direct inspection at `ctx.cwd`. */
function accountStateInspector(
  ctx: ExtensionCommandContext,
  dependencies: AtuinAccountExtensionDependencies,
  backend: AtuinBackend,
): () => AtuinStateSnapshot {
  const inspect =
    dependencies.inspectLoginState ??
    ((_backend: AtuinBackend) => {
      const inspectDeps = createNodeDeps({ cwd: ctx.cwd });
      return inspectAtuinState({ backend, deps: inspectDeps });
    });
  return () => inspect(backend);
}

function notifyAccountError(
  ctx: ExtensionCommandContext,
  error: unknown,
  fallback: string,
): void {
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
      : fallback,
    "error",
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
    const deps = (dependencies.createLoginDeps ?? createNodeLoginDeps)({
      prompts: createUiLoginPrompts(ctx),
      inspectState: accountStateInspector(ctx, dependencies, backend),
      overrides: {
        ...(ctx.signal !== undefined ? { cancelSignal: ctx.signal } : {}),
      },
    });
    const result = await (dependencies.runLogin ?? runLogin)(deps, options);
    ctx.ui.notify(loginResultMessage(result), "info");
  } catch (error) {
    notifyAccountError(ctx, error, "Atuin login failed");
  }
}

async function runAtuinRegister(
  args: string,
  ctx: ExtensionCommandContext,
  dependencies: AtuinAccountExtensionDependencies,
): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify(
      `/${REGISTER_COMMAND_NAME} requires an interactive session`,
      "error",
    );
    return;
  }
  const trimmed = args.trim();
  const options: RegisterOptions =
    trimmed === "" ? {} : { addressArg: trimmed };

  try {
    const backend = readConfiguredBackend(ctx, dependencies);
    const deps = (dependencies.createLoginDeps ?? createNodeLoginDeps)({
      prompts: createUiLoginPrompts(ctx),
      inspectState: accountStateInspector(ctx, dependencies, backend),
    });
    const result = await (dependencies.runRegister ?? runRegister)(
      deps,
      options,
    );
    ctx.ui.notify(registerResultMessage(result), "info");
  } catch (error) {
    notifyAccountError(ctx, error, "Atuin registration failed");
  }
}

function passwordResultMessage(result: PasswordChangeResult): string {
  return `Atuin password changed on ${result.server} (${result.protocol})`;
}

async function runAtuinPassword(
  ctx: ExtensionCommandContext,
  dependencies: AtuinAccountExtensionDependencies,
): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify(
      `/${PASSWORD_COMMAND_NAME} requires an interactive session`,
      "error",
    );
    return;
  }
  try {
    const backend = readConfiguredBackend(ctx, dependencies);
    const deps = (dependencies.createLoginDeps ?? createNodeLoginDeps)({
      prompts: createUiLoginPrompts(ctx),
      inspectState: accountStateInspector(ctx, dependencies, backend),
      overrides: {
        ...(ctx.signal !== undefined ? { cancelSignal: ctx.signal } : {}),
      },
    });
    const result = await (dependencies.runPasswordChange ?? runPasswordChange)(
      deps,
    );
    ctx.ui.notify(passwordResultMessage(result), "info");
  } catch (error) {
    notifyAccountError(ctx, error, "Atuin password change failed");
  }
}

async function runAtuinLogoutCommand(
  ctx: ExtensionCommandContext,
  dependencies: AtuinAccountExtensionDependencies,
): Promise<void> {
  try {
    const backend = readConfiguredBackend(ctx, dependencies);
    const deps = (dependencies.createLogoutDeps ?? createNodeLogoutDeps)({
      notify: (message, level) => ctx.ui.notify(message, level),
      inspectState: accountStateInspector(ctx, dependencies, backend),
    });
    // Destructive by design (spec: no confirmation) — the orchestrator
    // fails closed on daemon/schema problems before mutating anything.
    await (dependencies.runLogout ?? runAtuinLogout)(deps);
  } catch (error) {
    notifyAccountError(ctx, error, "Atuin logout failed");
  }
}

function defaultKeyDisplayDeps(
  ctx: ExtensionCommandContext,
  dependencies: AtuinAccountExtensionDependencies,
): KeyDisplayDeps {
  if (dependencies.keyDisplayDeps !== undefined) {
    return dependencies.keyDisplayDeps;
  }
  const inspectDeps = createNodeDeps({ cwd: ctx.cwd });
  return {
    env: inspectDeps.env,
    exists: inspectDeps.exists,
    readText: inspectDeps.readText,
  };
}

async function runAtuinKey(
  ctx: ExtensionCommandContext,
  dependencies: AtuinAccountExtensionDependencies,
): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify(
      `/${KEY_COMMAND_NAME} requires an interactive session`,
      "error",
    );
    return;
  }
  // The masked overlay is a TUI component; other modes get a clean error.
  if (ctx.mode !== "tui") {
    ctx.ui.notify(`/${KEY_COMMAND_NAME} requires the interactive TUI`, "error");
    return;
  }
  try {
    const backend = readConfiguredBackend(ctx, dependencies);
    const snapshot = accountStateInspector(ctx, dependencies, backend)();
    const resolution =
      dependencies.resolveKey !== undefined
        ? dependencies.resolveKey(snapshot)
        : resolveKeyDisplay(defaultKeyDisplayDeps(ctx, dependencies), snapshot);
    const input: AtuinKeyOverlayInput = {
      material: resolution.material,
      source: resolution.source,
      envOverride: resolution.envOverride,
      keyPath: snapshot.config.keyPath,
    };
    const copy = dependencies.copyKey ?? copyToClipboard;
    await (dependencies.presentKey ?? presentAtuinKey)(ctx, input, copy);
    // Nothing is notified on success: the overlay itself is the surface and
    // secret material must never reach notifications or the transcript.
  } catch (error) {
    notifyAccountError(ctx, error, "could not load the Atuin encryption key");
  }
}

/**
 * Pi extension entrypoint for the Atuin account lifecycle: register, login,
 * logout, key, and status surfaces.
 *
 * `/atuin:register` and `/atuin:login` share the same key-verification flow;
 * `/atuin:logout` is the destructive local reset (sessions + key file +
 * plaintext history rows, encrypted records preserved); `/atuin:key` shows
 * the encryption key in a masked overlay. All orchestration logic lives in
 * Pi-free modules under `shared/`.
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

  pi.registerCommand(REGISTER_COMMAND_NAME, {
    description:
      "Register a new account on an Atuin sync server (legacy; optional server URL argument)",
    handler: async (args, ctx) => {
      await runAtuinRegister(args, ctx, dependencies);
    },
  });

  pi.registerCommand(PASSWORD_COMMAND_NAME, {
    description:
      "Change the Atuin account password (current + new password; a two-factor code is requested when the account requires it)",
    handler: async (_args, ctx) => {
      await runAtuinPassword(ctx, dependencies);
    },
  });

  pi.registerCommand(LOGOUT_COMMAND_NAME, {
    description:
      "Log out of Atuin: delete sessions, the encryption key, and plaintext history rows (encrypted records are preserved)",
    handler: async (_args, ctx) => {
      await runAtuinLogoutCommand(ctx, dependencies);
    },
  });

  pi.registerCommand(KEY_COMMAND_NAME, {
    description:
      "Show the Atuin encryption key in a masked overlay (mnemonic or base64, copy to clipboard)",
    handler: async (_args, ctx) => {
      await runAtuinKey(ctx, dependencies);
    },
  });
}
