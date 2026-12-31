import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import piAtuinAccount, { type AtuinKeyOverlayInput } from "./atuin-account";
import { accountError } from "../shared/account/errors";
import { AtuinKey } from "../shared/crypto/key";
import type { AtuinLoginDeps, LoginPrompts } from "../shared/account/login";
import type {
  LoginOptions,
  LoginResult,
} from "../shared/account/login-dispatch";
import type {
  LegacyRegisterOptions,
  LegacyRegisterResult,
} from "../shared/account/register";
import type {
  AtuinLogoutDeps,
  AtuinLogoutResult,
} from "../shared/account/logout";
import { baseSnapshot } from "../test/snapshot-fixture";
import { makeExtensionApi } from "../test/pi-mock";
import type { AtuinBackend } from "../shared/settings";

function makeCommandContext(overrides: Record<string, unknown> = {}) {
  return {
    cwd: "/work",
    mode: "tui",
    hasUI: true,
    ui: {
      custom: vi.fn().mockResolvedValue(null),
      notify: vi.fn(),
      select: vi.fn(),
      input: vi.fn(),
      confirm: vi.fn(),
    },
    ...overrides,
  } as unknown as ExtensionCommandContext;
}

function registerAndGetHandler(
  dependencies: Parameters<typeof piAtuinAccount>[1] = {},
  commandName = "atuin",
) {
  const pi = makeExtensionApi();
  piAtuinAccount(pi, dependencies);
  const registerCommand = pi.registerCommand as ReturnType<typeof vi.fn>;
  const call = registerCommand.mock.calls.find(
    ([name]) => name === commandName,
  );
  expect(call).toBeDefined();
  return call![1] as {
    handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  };
}

describe("piAtuinAccount", () => {
  it("registers settings and the /atuin command", () => {
    const pi = makeExtensionApi();
    piAtuinAccount(pi);
    const emit = pi.events.emit as ReturnType<typeof vi.fn>;
    expect(emit).toHaveBeenCalledWith(
      "pi-extension-settings:register",
      expect.objectContaining({ name: "pi-completion-atuin" }),
    );
    const registerCommand = pi.registerCommand as ReturnType<typeof vi.fn>;
    expect(registerCommand).toHaveBeenCalledWith(
      "atuin",
      expect.objectContaining({ description: expect.any(String) }),
    );
  });

  it("shows the rendered status snapshot for /atuin", async () => {
    const presentStatus = vi.fn().mockResolvedValue(null);
    const command = registerAndGetHandler({
      readSetting: () => "auto",
      inspectState: () => baseSnapshot(),
      presentStatus,
    });
    const ctx = makeCommandContext();
    await command.handler("", ctx);
    expect(presentStatus).toHaveBeenCalledOnce();
    const text = presentStatus.mock.calls[0]![1] as string;
    expect(text).toContain("Atuin 18.30.x");
    expect(text).toContain("protocol hub");
  });

  it("passes the configured backend to the inspector", async () => {
    const seen: AtuinBackend[] = [];
    const command = registerAndGetHandler({
      readSetting: (_n, id) => (id === "backend" ? "cli" : undefined),
      inspectState: (backend) => {
        seen.push(backend);
        return baseSnapshot();
      },
      presentStatus: vi.fn().mockResolvedValue(null),
    });
    await command.handler("status", makeCommandContext());
    expect(seen).toEqual(["cli"]);
  });

  it("rejects unknown subcommands without inspecting", async () => {
    const inspectState = vi.fn();
    const command = registerAndGetHandler({
      readSetting: () => "auto",
      inspectState,
      presentStatus: vi.fn(),
    });
    const ctx = makeCommandContext();
    await command.handler("login", ctx);
    expect(inspectState).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Usage: /atuin [status]",
      "info",
    );
  });

  it("notifies on inspection failure", async () => {
    const command = registerAndGetHandler({
      readSetting: () => "auto",
      inspectState: () => {
        throw new Error("boom");
      },
      presentStatus: vi.fn(),
    });
    const ctx = makeCommandContext();
    await command.handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith("boom", "error");
  });

  it("offers account-management actions when logged in", async () => {
    const presentStatus = vi.fn().mockResolvedValue(null);
    const command = registerAndGetHandler({
      readSetting: () => "auto",
      inspectState: () => baseSnapshot(),
      presentStatus,
    });
    await command.handler("", makeCommandContext());
    const actions = presentStatus.mock.calls[0]![2] as {
      key: string;
      command: string;
    }[];
    expect(actions.map((a) => a.key)).toEqual(["k", "p", "o"]);
    expect(actions.map((a) => a.command)).toEqual([
      "/atuin:key",
      "/atuin:password",
      "/atuin:logout",
    ]);
  });

  it("offers login/register actions when logged out", async () => {
    const loggedOut = baseSnapshot();
    loggedOut.auth = { ...loggedOut.auth, state: "none", loggedIn: false };
    const presentStatus = vi.fn().mockResolvedValue(null);
    const command = registerAndGetHandler({
      readSetting: () => "auto",
      inspectState: () => loggedOut,
      presentStatus,
    });
    await command.handler("", makeCommandContext());
    const actions = presentStatus.mock.calls[0]![2] as {
      key: string;
      command: string;
    }[];
    expect(actions.map((a) => a.key)).toEqual(["l", "r"]);
    expect(actions.map((a) => a.command)).toEqual([
      "/atuin:login",
      "/atuin:register",
    ]);
  });

  it("dispatches a chosen action to its command runner", async () => {
    const loggedOut = baseSnapshot();
    loggedOut.auth = { ...loggedOut.auth, state: "none", loggedIn: false };
    const loginResult: LoginResult = {
      address: "https://sync.example.com/",
      server: "sync.example.com",
      protocol: "legacy",
      key: "generated",
      keyVerified: "remote",
      configChanged: false,
    };
    const runLogin = vi.fn(async () => loginResult);
    const command = registerAndGetHandler({
      readSetting: () => "auto",
      inspectState: () => loggedOut,
      presentStatus: vi.fn().mockResolvedValue("l"),
      runLogin,
      createLoginDeps: () => ({}) as never,
      inspectLoginState: () => loggedOut,
    });
    const ctx = makeCommandContext();
    await command.handler("", ctx);
    expect(runLogin).toHaveBeenCalledOnce();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Logged in to sync.example.com"),
      "info",
    );
  });

  it("runs no action when the view is dismissed", async () => {
    const runLogin = vi.fn();
    const runLogout = vi.fn();
    const command = registerAndGetHandler({
      readSetting: () => "auto",
      inspectState: () => baseSnapshot(),
      presentStatus: vi.fn().mockResolvedValue(null),
      runLogin,
      runLogout,
    });
    await command.handler("", makeCommandContext());
    expect(runLogin).not.toHaveBeenCalled();
    expect(runLogout).not.toHaveBeenCalled();
  });
});

describe("/atuin:login", () => {
  const loginResult: LoginResult = {
    address: "https://sync.example.com/",
    server: "sync.example.com",
    protocol: "legacy",
    key: "generated",
    keyVerified: "remote",
    configChanged: true,
  };

  it("registers the atuin:login command", () => {
    const pi = makeExtensionApi();
    piAtuinAccount(pi);
    const registerCommand = pi.registerCommand as ReturnType<typeof vi.fn>;
    expect(registerCommand).toHaveBeenCalledWith(
      "atuin:login",
      expect.objectContaining({ description: expect.any(String) }),
    );
  });

  it("refuses to run without a UI surface", async () => {
    const runLogin = vi.fn();
    const command = registerAndGetHandler(
      { readSetting: () => "auto", runLogin },
      "atuin:login",
    );
    const ctx = makeCommandContext({ hasUI: false });
    await command.handler("", ctx);
    expect(runLogin).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("interactive"),
      "error",
    );
  });

  it("passes the address argument through and notifies the result", async () => {
    const seen: { options?: LoginOptions } = {};
    const runLogin = vi.fn(
      async (_deps: AtuinLoginDeps, options: LoginOptions) => {
        seen.options = options;
        return loginResult;
      },
    );
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runLogin,
        createLoginDeps: () => ({}) as never,
        inspectLoginState: () => baseSnapshot(),
      },
      "atuin:login",
    );
    const ctx = makeCommandContext();
    await command.handler("  https://sync.example.com  ", ctx);
    expect(seen.options).toEqual({
      addressArg: "https://sync.example.com",
    });
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("sync.example.com"),
      "info",
    );
  });

  it("omits the address option for bare /atuin:login", async () => {
    const seen: { options?: LoginOptions } = {};
    const runLogin = vi.fn(
      async (_deps: AtuinLoginDeps, options: LoginOptions) => {
        seen.options = options;
        return loginResult;
      },
    );
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runLogin,
        createLoginDeps: () => ({}) as never,
        inspectLoginState: () => baseSnapshot(),
      },
      "atuin:login",
    );
    await command.handler("   ", makeCommandContext());
    expect(seen.options).toEqual({});
  });

  it("parses the hub/legacy keyword as an explicit protocol hint", async () => {
    const seen: LoginOptions[] = [];
    const runLogin = vi.fn(
      async (_deps: AtuinLoginDeps, options: LoginOptions) => {
        seen.push(options);
        return loginResult;
      },
    );
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runLogin,
        createLoginDeps: () => ({}) as never,
        inspectLoginState: () => baseSnapshot(),
      },
      "atuin:login",
    );

    await command.handler("hub https://sync.example.com", makeCommandContext());
    await command.handler("legacy", makeCommandContext());
    await command.handler("Hub", makeCommandContext());

    expect(seen).toEqual([
      { protocolHint: "hub", addressArg: "https://sync.example.com" },
      { protocolHint: "legacy" },
      { protocolHint: "hub" },
    ]);
  });

  it("includes the auth method in the Hub result message", async () => {
    const hubResult: LoginResult = {
      address: "https://api.atuin.sh/",
      server: "api.atuin.sh",
      protocol: "hub",
      authMethod: "browser",
      key: "existing",
      keyVerified: "remote",
      configChanged: false,
    };
    const runLogin = vi.fn(async () => hubResult);
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runLogin,
        createLoginDeps: () => ({}) as never,
        inspectLoginState: () => baseSnapshot(),
      },
      "atuin:login",
    );
    const ctx = makeCommandContext();
    await command.handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("(hub via browser)"),
      "info",
    );
  });

  it("maps AtuinAccountError to a notification and swallows it", async () => {
    const runLogin = vi.fn(async () => {
      throw accountError("account.daemon-active", "daemon is running");
    });
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runLogin,
        createLoginDeps: () => ({}) as never,
        inspectLoginState: () => baseSnapshot(),
      },
      "atuin:login",
    );
    const ctx = makeCommandContext();
    await command.handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith("daemon is running", "error");
  });

  it("reports cancellation at info level", async () => {
    const runLogin = vi.fn(async () => {
      throw accountError("account.cancelled", "login cancelled");
    });
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runLogin,
        createLoginDeps: () => ({}) as never,
        inspectLoginState: () => baseSnapshot(),
      },
      "atuin:login",
    );
    const ctx = makeCommandContext();
    await command.handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith("login cancelled", "info");
  });

  it("adapts ctx.ui into LoginPrompts (select label→value, masked secret)", async () => {
    let capturedPrompts: LoginPrompts | undefined;
    const runLogin = vi.fn(async (deps: AtuinLoginDeps) => {
      capturedPrompts = deps.prompts;
      return loginResult;
    });
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runLogin,
        inspectLoginState: () => baseSnapshot(),
        createLoginDeps: (input) => {
          capturedPrompts = input.prompts;
          return { prompts: input.prompts } as unknown as AtuinLoginDeps;
        },
      },
      "atuin:login",
    );

    const ctx = makeCommandContext();
    (ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValue(
      "Legacy (username + password)",
    );
    (ctx.ui.input as ReturnType<typeof vi.fn>).mockResolvedValue("alice");
    // Masked overlay: type "s3cret" then press Enter.
    (ctx.ui.custom as ReturnType<typeof vi.fn>).mockImplementation(
      (
        factory: (
          tui: unknown,
          theme: unknown,
          kb: unknown,
          done: (v: string | undefined) => void,
        ) => { handleInput(d: string): void },
      ) =>
        new Promise<string | undefined>((resolve) => {
          const component = factory(
            {},
            { fg: (_c: string, t: string) => t },
            {},
            resolve,
          );
          for (const ch of "s3cret") component.handleInput(ch);
          component.handleInput("\r");
        }),
    );

    await command.handler("", ctx);

    expect(capturedPrompts).toBeDefined();
    const prompts = capturedPrompts!;

    // select: labels are shown, the option value comes back.
    const picked = await prompts.select({
      title: "protocol?",
      options: [
        { value: "legacy", label: "Legacy (username + password)" },
        { value: "hub", label: "Hub" },
      ],
    });
    expect(picked).toBe("legacy");
    expect(ctx.ui.select).toHaveBeenCalledWith("protocol?", [
      "Legacy (username + password)",
      "Hub",
    ]);

    // text delegates to ui.input.
    await expect(
      prompts.text({ title: "user", placeholder: "name" }),
    ).resolves.toBe("alice");

    // secret goes through the masked overlay and returns the typed value.
    await expect(
      prompts.secret({ title: "pw", allowEmpty: false }),
    ).resolves.toBe("s3cret");

    // Escape cancels the masked overlay → undefined.
    (ctx.ui.custom as ReturnType<typeof vi.fn>).mockImplementationOnce(
      (
        factory: (
          tui: unknown,
          theme: unknown,
          kb: unknown,
          done: (v: string | undefined) => void,
        ) => { handleInput(d: string): void },
      ) =>
        new Promise<string | undefined>((resolve) => {
          const component = factory(
            {},
            { fg: (_c: string, t: string) => t },
            {},
            resolve,
          );
          component.handleInput("\x1b");
        }),
    );
    await expect(
      prompts.secret({ title: "pw", allowEmpty: true }),
    ).resolves.toBeUndefined();
  });
});

describe("/atuin:register", () => {
  const registerResult: LegacyRegisterResult = {
    address: "https://sync.example.com/",
    server: "sync.example.com",
    protocol: "legacy",
    key: "provided",
    keyVerified: "remote",
    configChanged: false,
  };

  it("registers the atuin:register command", () => {
    const pi = makeExtensionApi();
    piAtuinAccount(pi);
    const registerCommand = pi.registerCommand as ReturnType<typeof vi.fn>;
    expect(registerCommand).toHaveBeenCalledWith(
      "atuin:register",
      expect.objectContaining({ description: expect.any(String) }),
    );
  });

  it("refuses to run without a UI surface", async () => {
    const runRegister = vi.fn();
    const command = registerAndGetHandler(
      { readSetting: () => "auto", runRegister },
      "atuin:register",
    );
    const ctx = makeCommandContext({ hasUI: false });
    await command.handler("", ctx);
    expect(runRegister).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("interactive"),
      "error",
    );
  });

  it("passes the address argument through and notifies the result", async () => {
    const seen: { options?: LegacyRegisterOptions } = {};
    const runRegister = vi.fn(
      async (_deps: AtuinLoginDeps, options: LegacyRegisterOptions) => {
        seen.options = options;
        return registerResult;
      },
    );
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runRegister,
        createLoginDeps: () => ({}) as never,
        inspectLoginState: () => baseSnapshot(),
      },
      "atuin:register",
    );
    const ctx = makeCommandContext();
    await command.handler("  https://sync.example.com  ", ctx);
    expect(seen.options).toEqual({
      addressArg: "https://sync.example.com",
    });
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Registered on sync.example.com"),
      "info",
    );
  });

  it("omits the address option for bare /atuin:register", async () => {
    const seen: { options?: LegacyRegisterOptions } = {};
    const runRegister = vi.fn(
      async (_deps: AtuinLoginDeps, options: LegacyRegisterOptions) => {
        seen.options = options;
        return registerResult;
      },
    );
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runRegister,
        createLoginDeps: () => ({}) as never,
        inspectLoginState: () => baseSnapshot(),
      },
      "atuin:register",
    );
    await command.handler("   ", makeCommandContext());
    expect(seen.options).toEqual({});
  });

  it("maps AtuinAccountError to a notification and swallows it", async () => {
    const runRegister = vi.fn(async () => {
      throw accountError("account.username-taken", "username is taken");
    });
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runRegister,
        createLoginDeps: () => ({}) as never,
        inspectLoginState: () => baseSnapshot(),
      },
      "atuin:register",
    );
    const ctx = makeCommandContext();
    await command.handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith("username is taken", "error");
  });

  it("reports cancellation at info level", async () => {
    const runRegister = vi.fn(async () => {
      throw accountError("account.cancelled", "registration cancelled");
    });
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runRegister,
        createLoginDeps: () => ({}) as never,
        inspectLoginState: () => baseSnapshot(),
      },
      "atuin:register",
    );
    const ctx = makeCommandContext();
    await command.handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "registration cancelled",
      "info",
    );
  });
});

describe("/atuin:logout", () => {
  const logoutResult: AtuinLogoutResult = {
    sessionsRemoved: true,
    keyRemoved: true,
    encryptionKeyEnvStillSet: false,
    historyRowsDeleted: 3,
    notes: [],
  };

  it("registers the atuin:logout command", () => {
    const pi = makeExtensionApi();
    piAtuinAccount(pi);
    const registerCommand = pi.registerCommand as ReturnType<typeof vi.fn>;
    expect(registerCommand).toHaveBeenCalledWith(
      "atuin:logout",
      expect.objectContaining({ description: expect.any(String) }),
    );
  });

  it("runs the logout orchestrator with wired notify/inspect deps", async () => {
    let capturedDeps: AtuinLogoutDeps | undefined;
    let capturedInput:
      | {
          notify: AtuinLogoutDeps["notify"];
          inspectState: () => unknown;
        }
      | undefined;
    const runLogout = vi.fn(async (deps: AtuinLogoutDeps) => {
      capturedDeps = deps;
      return logoutResult;
    });
    const createLogoutDeps = vi.fn(
      (input: {
        notify: AtuinLogoutDeps["notify"];
        inspectState: () => ReturnType<typeof baseSnapshot>;
      }) => {
        capturedInput = input;
        return {} as AtuinLogoutDeps;
      },
    );
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runLogout,
        createLogoutDeps,
        inspectLoginState: () => baseSnapshot(),
      },
      "atuin:logout",
    );
    const ctx = makeCommandContext();
    await command.handler("", ctx);

    expect(runLogout).toHaveBeenCalledOnce();
    expect(capturedDeps).toBeDefined();
    expect(capturedInput).toBeDefined();
    // inspectState resolves through the shared inspector seam.
    expect(capturedInput!.inspectState()).toEqual(baseSnapshot());
    // notify routes to ctx.ui.notify.
    capturedInput!.notify("hello", "info");
    expect(ctx.ui.notify).toHaveBeenCalledWith("hello", "info");
  });

  it("notifies orchestrator errors", async () => {
    const runLogout = vi.fn(async () => {
      throw accountError("account.daemon-active", "daemon is running");
    });
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runLogout,
        createLogoutDeps: () => ({}) as never,
        inspectLoginState: () => baseSnapshot(),
      },
      "atuin:logout",
    );
    const ctx = makeCommandContext();
    await command.handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith("daemon is running", "error");
  });
});

describe("/atuin:key", () => {
  const KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(7));
  const material = {
    mnemonic: KEY.toMnemonic(),
    base64: KEY.encode(),
  };

  function keyResolution(overrides: Record<string, unknown> = {}) {
    return {
      material,
      source: "key-file" as const,
      envOverride: false,
      ...overrides,
    };
  }

  it("registers the atuin:key command", () => {
    const pi = makeExtensionApi();
    piAtuinAccount(pi);
    const registerCommand = pi.registerCommand as ReturnType<typeof vi.fn>;
    expect(registerCommand).toHaveBeenCalledWith(
      "atuin:key",
      expect.objectContaining({ description: expect.any(String) }),
    );
  });

  it("refuses to run without a UI surface", async () => {
    const resolveKey = vi.fn();
    const command = registerAndGetHandler(
      { readSetting: () => "auto", resolveKey },
      "atuin:key",
    );
    const ctx = makeCommandContext({ hasUI: false });
    await command.handler("", ctx);
    expect(resolveKey).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("interactive"),
      "error",
    );
  });

  it("refuses to run outside the TUI", async () => {
    const resolveKey = vi.fn();
    const command = registerAndGetHandler(
      { readSetting: () => "auto", resolveKey },
      "atuin:key",
    );
    const ctx = makeCommandContext({ mode: "rpc" });
    await command.handler("", ctx);
    expect(resolveKey).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("TUI"),
      "error",
    );
  });

  it("presents the resolved material in the overlay and never notifies secrets", async () => {
    const seen: { input?: AtuinKeyOverlayInput; copy?: unknown } = {};
    const copyKey = vi.fn().mockResolvedValue(undefined);
    const presentKey = vi.fn(
      async (
        _ctx: ExtensionCommandContext,
        input: AtuinKeyOverlayInput,
        copy: (text: string) => Promise<void>,
      ) => {
        seen.input = input;
        seen.copy = copy;
        return null;
      },
    );
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        inspectLoginState: () => baseSnapshot(),
        resolveKey: () => keyResolution({ envOverride: true }),
        presentKey,
        copyKey,
      },
      "atuin:key",
    );
    const ctx = makeCommandContext();
    await command.handler("", ctx);

    expect(presentKey).toHaveBeenCalledOnce();
    expect(seen.input).toEqual({
      material,
      source: "key-file",
      envOverride: true,
      keyPath: "/home/u/.atuin/data/key",
    });
    expect(seen.copy).toBe(copyKey);
    // No notification may carry secret material.
    for (const call of (ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls) {
      expect(String(call[0])).not.toContain(material.mnemonic.split(" ")[0]!);
      expect(String(call[0])).not.toContain(material.base64);
    }
  });

  it("resolves via keyDisplayDeps when no resolveKey seam is given", async () => {
    const seen: { input?: AtuinKeyOverlayInput } = {};
    const presentKey = vi.fn(
      async (_ctx: ExtensionCommandContext, input: AtuinKeyOverlayInput) => {
        seen.input = input;
        return null;
      },
    );
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        inspectLoginState: () => baseSnapshot(),
        keyDisplayDeps: {
          env: {},
          exists: (p) => p === "/home/u/.atuin/data/key",
          readText: (p) =>
            p === "/home/u/.atuin/data/key" ? KEY.encode() : undefined,
        },
        presentKey,
      },
      "atuin:key",
    );
    await command.handler("", makeCommandContext());
    expect(seen.input?.source).toBe("key-file");
    expect(seen.input?.material.mnemonic).toBe(material.mnemonic);
  });

  it("notifies resolution errors without opening the overlay", async () => {
    const presentKey = vi.fn();
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        inspectLoginState: () => baseSnapshot(),
        resolveKey: () => {
          throw accountError("account.key-missing", "no key found");
        },
        presentKey,
      },
      "atuin:key",
    );
    const ctx = makeCommandContext();
    await command.handler("", ctx);
    expect(presentKey).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith("no key found", "error");
  });

  it("drives the real overlay: masked by default, reveal, base64 toggle, copy, copy-failure stays open", async () => {
    const copyKey = vi.fn().mockResolvedValue(undefined);
    let view:
      | {
          render(w: number): readonly string[];
          handleInput(d: string): void;
        }
      | undefined;
    let settled = false;
    const requestRender = vi.fn();
    const ctx = makeCommandContext();
    (ctx.ui.custom as ReturnType<typeof vi.fn>).mockImplementation(
      (
        factory: (
          tui: { requestRender(): void },
          theme: { fg(c: string, t: string): string },
          kb: unknown,
          done: (v: null) => void,
        ) => {
          render(w: number): readonly string[];
          handleInput(d: string): void;
        },
      ) =>
        new Promise<null>((resolve) => {
          view = factory(
            { requestRender },
            { fg: (_c: string, t: string) => t },
            {},
            (v) => resolve(v),
          );
        }),
    );
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        inspectLoginState: () => baseSnapshot(),
        resolveKey: () => keyResolution(),
        copyKey,
      },
      "atuin:key",
    );
    const finished = command.handler("", ctx).then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(view).toBeDefined());
    const v = view!;

    // Wide viewport so wrapped secret lines stay contiguous for assertions.
    const W = 300;

    // Masked by default: bullets, no mnemonic words, no base64.
    const masked = v.render(W).join("\n");
    expect(masked).toContain("•");
    expect(masked).not.toContain(material.mnemonic.split(" ")[0]!);
    expect(masked).not.toContain(material.base64);
    expect(masked).toContain("[mnemonic]");

    // Reveal shows the mnemonic.
    v.handleInput("r");
    expect(v.render(W).join("\n")).toContain(material.mnemonic);

    // Toggle to base64 (still revealed).
    v.handleInput("b");
    const b64 = v.render(W).join("\n");
    expect(b64).toContain("[base64]");
    expect(b64).toContain(material.base64);

    // Copy uses the currently displayed encoding.
    v.handleInput("c");
    await vi.waitFor(() =>
      expect(copyKey).toHaveBeenCalledWith(material.base64),
    );
    await vi.waitFor(() =>
      expect(v.render(W).join("\n")).toContain("copied base64"),
    );
    // requestRender fires in the copy promise's finally — copyInFlight is
    // clear only after it, so wait before pressing "c" again.
    await vi.waitFor(() => expect(requestRender).toHaveBeenCalledTimes(1));
    expect(settled).toBe(false);

    // Copy failure keeps the overlay open with an error status.
    copyKey.mockRejectedValueOnce(new Error("no clipboard"));
    v.handleInput("b"); // back to mnemonic
    v.handleInput("c");
    await vi.waitFor(() =>
      expect(v.render(W).join("\n")).toContain("copy failed"),
    );
    expect(settled).toBe(false);

    // Escape closes.
    v.handleInput("\x1b");
    await finished;
    expect(settled).toBe(true);
  });
});

describe("/atuin:password", () => {
  const passwordResult = {
    server: "sync.example.com",
    protocol: "hub",
  } as const;

  it("registers the atuin:password command", () => {
    const pi = makeExtensionApi();
    piAtuinAccount(pi);
    const registerCommand = pi.registerCommand as ReturnType<typeof vi.fn>;
    expect(registerCommand).toHaveBeenCalledWith(
      "atuin:password",
      expect.objectContaining({ description: expect.any(String) }),
    );
  });

  it("refuses to run without a UI surface", async () => {
    const runPasswordChange = vi.fn();
    const command = registerAndGetHandler(
      { readSetting: () => "auto", runPasswordChange },
      "atuin:password",
    );
    const ctx = makeCommandContext({ hasUI: false });
    await command.handler("", ctx);
    expect(runPasswordChange).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("interactive"),
      "error",
    );
  });

  it("runs the orchestrator with wired deps and notifies the result", async () => {
    let capturedDeps: AtuinLoginDeps | undefined;
    const runPasswordChange = vi.fn(async (deps: AtuinLoginDeps) => {
      capturedDeps = deps;
      return passwordResult;
    });
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runPasswordChange,
        createLoginDeps: (input) => input as never,
        inspectLoginState: () => baseSnapshot(),
      },
      "atuin:password",
    );
    const ctx = makeCommandContext();
    await command.handler("", ctx);

    expect(runPasswordChange).toHaveBeenCalledOnce();
    expect(capturedDeps).toBeDefined();
    // inspectState resolves through the shared inspector seam.
    expect(capturedDeps!.inspectState()).toEqual(baseSnapshot());
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("sync.example.com"),
      "info",
    );
    // The success message never carries secret material.
    for (const call of (ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls) {
      expect(String(call[0])).not.toMatch(/password\s*[:=]/i);
    }
  });

  it("maps AtuinAccountError to a notification and swallows it", async () => {
    const runPasswordChange = vi.fn(async () => {
      throw accountError("account.daemon-active", "daemon is running");
    });
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runPasswordChange,
        createLoginDeps: () => ({}) as never,
        inspectLoginState: () => baseSnapshot(),
      },
      "atuin:password",
    );
    const ctx = makeCommandContext();
    await command.handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith("daemon is running", "error");
  });

  it("reports cancellation at info level", async () => {
    const runPasswordChange = vi.fn(async () => {
      throw accountError("account.cancelled", "password change cancelled");
    });
    const command = registerAndGetHandler(
      {
        readSetting: () => "auto",
        runPasswordChange,
        createLoginDeps: () => ({}) as never,
        inspectLoginState: () => baseSnapshot(),
      },
      "atuin:password",
    );
    const ctx = makeCommandContext();
    await command.handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "password change cancelled",
      "info",
    );
  });
});
