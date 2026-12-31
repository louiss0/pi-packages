import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import piAtuinSync, { type AtuinSyncExtensionDependencies } from "./atuin-sync";
import type { SyncRunResult, SyncService } from "../shared/sync/service";
import { makeExtensionApi } from "../test/pi-mock";

interface RegisteredCommand {
  description: string;
  handler: (args: string, ctx: unknown) => Promise<void> | void;
}

interface CapturedPi {
  api: ExtensionAPI;
  commands: Map<string, RegisteredCommand>;
  handlers: Map<string, (event: unknown, ctx: unknown) => void>;
  emits: { name: string; payload: unknown }[];
}

function capturePi(): CapturedPi {
  const commands = new Map<string, RegisteredCommand>();
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const emits: { name: string; payload: unknown }[] = [];
  const api = {
    events: {
      emit: vi.fn((name: string, payload: unknown) => {
        emits.push({ name, payload });
      }),
      on: vi.fn(),
    },
    on: vi.fn(
      (name: string, handler: (event: unknown, ctx: unknown) => void) => {
        handlers.set(name, handler);
      },
    ),
    registerCommand: vi.fn((name: string, def: RegisteredCommand) => {
      commands.set(name, def);
    }),
    registerShortcut: vi.fn(),
  } as unknown as ExtensionAPI;
  return { api, commands, handlers, emits };
}

function fakeService(result: SyncRunResult): SyncService {
  return {
    autoSyncTick: vi.fn(async () => ({ status: "skipped" }) as SyncRunResult),
    manualSync: vi.fn(async () => result),
    reconcile: vi.fn(async () => ({ applied: 0, skipped: 0 })),
    close: vi.fn(),
  };
}

function sessionCtx(notify: ReturnType<typeof vi.fn>) {
  return {
    cwd: "/tmp",
    ui: { notify },
  };
}

describe("piAtuinSync", () => {
  it("registers the atuin:sync command and emits settings", () => {
    const pi = capturePi();
    const deps: AtuinSyncExtensionDependencies = {
      createDeps: () => ({}) as never,
      createService: () => fakeService({ status: "skipped" }),
    };
    piAtuinSync(pi.api, deps);
    expect(pi.commands.has("atuin:sync")).toBe(true);
    expect(pi.commands.get("atuin:sync")?.description).toContain("Sync");
    expect(
      pi.emits.some((e) => e.name === "pi-extension-settings:register"),
    ).toBe(true);
  });

  it("manual sync reports synced and in-progress results", async () => {
    const pi = capturePi();
    const service = fakeService({
      status: "synced",
      uploaded: 2,
      downloaded: 1,
      materialized: 1,
    });
    piAtuinSync(pi.api, {
      createDeps: () => ({}) as never,
      createService: () => service,
    });

    const notify = vi.fn();
    const ctx = sessionCtx(notify);
    pi.handlers.get("session_start")?.({}, ctx);

    const cmd = pi.commands.get("atuin:sync")!;
    await cmd.handler("", ctx);
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("uploaded 2"),
      "info",
    );

    (service.manualSync as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: "in-progress",
    });
    await cmd.handler("", ctx);
    expect(notify).toHaveBeenCalledWith(
      "Atuin sync is already in progress",
      "info",
    );
  });

  it("reports sync failure as an error notification", async () => {
    const pi = capturePi();
    piAtuinSync(pi.api, {
      createDeps: () => ({}) as never,
      createService: () =>
        fakeService({ status: "failed", reason: "wrong key" }),
    });
    const notify = vi.fn();
    const ctx = sessionCtx(notify);
    pi.handlers.get("session_start")?.({}, ctx);
    await pi.commands.get("atuin:sync")!.handler("", ctx);
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("wrong key"),
      "error",
    );
  });

  it("session_shutdown clears the poll and closes the service", async () => {
    const pi = capturePi();
    const service = fakeService({ status: "skipped" });
    piAtuinSync(pi.api, {
      createDeps: () => ({}) as never,
      createService: () => service,
    });
    const ctx = sessionCtx(vi.fn());
    pi.handlers.get("session_start")?.({}, ctx);
    pi.handlers.get("session_shutdown")?.({}, ctx);
    expect(service.close).toHaveBeenCalled();
  });
});
