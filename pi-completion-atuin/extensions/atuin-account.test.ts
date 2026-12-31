import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import piAtuinAccount from "./atuin-account";
import { accountError } from "../shared/account/errors";
import type { AtuinLoginDeps, LoginPrompts } from "../shared/account/login";
import type {
  LoginOptions,
  LoginResult,
} from "../shared/account/login-dispatch";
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
