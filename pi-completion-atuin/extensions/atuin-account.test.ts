import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import piAtuinAccount from "./atuin-account";
import { baseSnapshot } from "../test/snapshot-fixture";
import { makeExtensionApi } from "../test/pi-mock";
import type { AtuinBackend } from "../shared/settings";

function makeCommandContext() {
  return {
    cwd: "/work",
    ui: {
      custom: vi.fn().mockResolvedValue(null),
      notify: vi.fn(),
    },
  } as unknown as ExtensionCommandContext;
}

function registerAndGetHandler(
  dependencies: Parameters<typeof piAtuinAccount>[1] = {},
) {
  const pi = makeExtensionApi();
  piAtuinAccount(pi, dependencies);
  const registerCommand = pi.registerCommand as ReturnType<typeof vi.fn>;
  const call = registerCommand.mock.calls.find(([name]) => name === "atuin");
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
