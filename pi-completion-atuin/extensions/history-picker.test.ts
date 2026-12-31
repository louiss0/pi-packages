import { describe, expect, it, vi } from "vitest";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { CompletionServiceDeps } from "../shared/completion/service";
import type { HistoryEntry } from "../shared/history/types";
import type { PickerCorpus } from "../shared/picker/corpus";
import { buildPickerRow } from "../shared/picker/rows";
import type { PickerService, PickerSession } from "../shared/picker/service";
import { makeExtensionApi } from "../test/pi-mock";
import piAtuinHistory from "./atuin-history";
import {
  createAtuinHistoryPickerController,
  type AtuinHistoryPickerDependencies,
} from "./history-picker";

const NOW_NS = 1_700_000_000_000_000_000_000n;

function entry(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id: "e1",
    timestampNs: NOW_NS - 1_000_000_000n,
    durationNs: 1n,
    exit: 0,
    command: "git status",
    cwd: "/work/project",
    session: "s1",
    hostname: "testhost:u",
    author: "u",
    ...overrides,
  };
}

function fakeSession(command = "git status"): PickerSession {
  const row = buildPickerRow(entry({ command }), { host: "testhost" });
  const corpus: PickerCorpus = {
    rows: [row],
    byId: new Map([[row.id, row]]),
    ids: [row.id],
  };
  return {
    corpus,
    searcher: { find: async () => [...corpus.ids] },
    homeDir: "/home/u",
    nowNs: NOW_NS,
  };
}

function fakeService(
  session: PickerSession | null,
  status: "ready" | "unavailable" = "ready",
): PickerService {
  return {
    status,
    ...(status === "unavailable" ? { detail: "no history.db" } : {}),
    ignoredFilterModes: [],
    open: vi.fn(async () => session),
    close: vi.fn(),
  };
}

interface MockUi {
  notify: ReturnType<typeof vi.fn>;
  getEditorText: ReturnType<typeof vi.fn>;
  setEditorText: ReturnType<typeof vi.fn>;
  custom: ReturnType<typeof vi.fn>;
}

function makeCtx(
  editorText = "",
  options: { signal?: AbortSignal; mode?: ExtensionContext["mode"] } = {},
): ExtensionContext & { ui: MockUi } {
  const ui: MockUi = {
    notify: vi.fn(),
    getEditorText: vi.fn(() => editorText),
    setEditorText: vi.fn(),
    custom: vi.fn(),
  };
  return {
    cwd: "/work/project",
    mode: options.mode ?? "tui",
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ui,
  } as unknown as ExtensionContext & { ui: MockUi };
}

function makeDeps(
  overrides: Partial<AtuinHistoryPickerDependencies> = {},
): AtuinHistoryPickerDependencies {
  return {
    readSetting: () => "auto",
    createDeps: () => ({}) as CompletionServiceDeps,
    ...overrides,
  };
}

describe("createAtuinHistoryPickerController", () => {
  it("inserts `!command` into an empty editor after a pick", async () => {
    const ctx = makeCtx("");
    const controller = createAtuinHistoryPickerController(
      makeDeps({
        createService: () => fakeService(fakeSession()),
        presentPicker: async () => "e1",
      }),
    );
    await controller.open(ctx);
    expect(ctx.ui.setEditorText).toHaveBeenCalledWith("!git status");
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it("replaces the command inside a `!` shell draft, preserving the prefix", async () => {
    const ctx = makeCtx("!git sta");
    const controller = createAtuinHistoryPickerController(
      makeDeps({
        createService: () => fakeService(fakeSession()),
        presentPicker: async () => "e1",
      }),
    );
    await controller.open(ctx);
    expect(ctx.ui.setEditorText).toHaveBeenCalledWith("!git status");
  });

  it("warns and leaves prose drafts untouched", async () => {
    const ctx = makeCtx("please review this");
    const controller = createAtuinHistoryPickerController(
      makeDeps({
        createService: () => fakeService(fakeSession()),
        presentPicker: async () => "e1",
      }),
    );
    await controller.open(ctx);
    expect(ctx.ui.setEditorText).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("not inserted"),
      "warning",
    );
  });

  it("does nothing when the picker is cancelled", async () => {
    const ctx = makeCtx("");
    const controller = createAtuinHistoryPickerController(
      makeDeps({
        createService: () => fakeService(fakeSession()),
        presentPicker: async () => null,
      }),
    );
    await controller.open(ctx);
    expect(ctx.ui.setEditorText).not.toHaveBeenCalled();
  });

  it("notifies once when the service is unavailable", async () => {
    const ctx = makeCtx("");
    const controller = createAtuinHistoryPickerController(
      makeDeps({
        createService: () => fakeService(null, "unavailable"),
        presentPicker: async () => "e1",
      }),
    );
    await controller.open(ctx);
    await controller.open(ctx);
    const warnings = ctx.ui.notify.mock.calls.filter(
      (call) => call[1] === "warning",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]![0]).toContain("unavailable");
  });

  it("reuses the session-cached service across opens and closes it", async () => {
    const service = fakeService(fakeSession());
    const createService = vi.fn(() => service);
    const ctx = makeCtx("");
    const controller = createAtuinHistoryPickerController(
      makeDeps({
        createService,
        presentPicker: async () => null,
      }),
    );
    await controller.open(ctx);
    await controller.open(ctx);
    expect(createService).toHaveBeenCalledTimes(1);
    expect(service.open).toHaveBeenCalledTimes(2);
    controller.close();
    expect(service.close).toHaveBeenCalledOnce();
  });

  it("passes a cancellable scan signal to service.open", async () => {
    const service = fakeService(fakeSession());
    const controller = createAtuinHistoryPickerController(
      makeDeps({
        createService: () => service,
        presentPicker: async () => null,
      }),
    );
    await controller.open(makeCtx(""));
    const options = vi.mocked(service.open).mock.calls[0]![0] as {
      signal?: AbortSignal;
    };
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.signal!.aborted).toBe(false);
  });

  it("aborts the in-flight corpus scan when the controller closes", async () => {
    let scanSignal: AbortSignal | undefined;
    const service: PickerService = {
      status: "ready",
      ignoredFilterModes: [],
      open: vi.fn(
        (options) =>
          new Promise<PickerSession | null>((resolve) => {
            scanSignal = options?.signal;
            scanSignal?.addEventListener("abort", () => resolve(null), {
              once: true,
            });
          }),
      ),
      close: vi.fn(),
    };
    const controller = createAtuinHistoryPickerController(
      makeDeps({
        createService: () => service,
        presentPicker: async () => null,
      }),
    );
    const pending = controller.open(makeCtx(""));
    // open() runs synchronously up to the first await — the scan signal
    // is already registered by now.
    expect(scanSignal).toBeInstanceOf(AbortSignal);
    expect(scanSignal!.aborted).toBe(false);
    controller.close();
    expect(scanSignal!.aborted).toBe(true);
    // The cancelled scan resolves to null and open() settles quietly.
    await expect(pending).resolves.toBeUndefined();
    expect(service.close).toHaveBeenCalledOnce();
  });

  it("aborts the in-flight scan when the session signal aborts", async () => {
    const sessionAbort = new AbortController();
    let scanSignal: AbortSignal | undefined;
    const service: PickerService = {
      status: "ready",
      ignoredFilterModes: [],
      open: vi.fn(
        (options) =>
          new Promise<PickerSession | null>((resolve) => {
            scanSignal = options?.signal;
            scanSignal?.addEventListener("abort", () => resolve(null), {
              once: true,
            });
          }),
      ),
      close: vi.fn(),
    };
    const controller = createAtuinHistoryPickerController(
      makeDeps({
        createService: () => service,
        presentPicker: async () => null,
      }),
    );
    const pending = controller.open(
      makeCtx("", { signal: sessionAbort.signal }),
    );
    expect(scanSignal!.aborted).toBe(false);
    sessionAbort.abort();
    expect(scanSignal!.aborted).toBe(true);
    await expect(pending).resolves.toBeUndefined();
  });
});

describe("piAtuinHistory alt+h wiring", () => {
  it("registers the alt+h shortcut and closes the picker on shutdown", async () => {
    const pi = makeExtensionApi();
    const service = fakeService(fakeSession());
    piAtuinHistory(pi, {
      createDeps: () => ({}) as never,
      createRecorder: () => ({ status: "disabled", close: vi.fn() }) as never,
      createOperations: () => ({ exec: vi.fn() }) as never,
      picker: makeDeps({
        createService: () => service,
        presentPicker: async () => null,
      }),
    });

    const registerShortcut = pi.registerShortcut as ReturnType<typeof vi.fn>;
    const call = registerShortcut.mock.calls.find(
      (args) => args[0] === "alt+h",
    );
    expect(call).toBeDefined();
    const handler = call![1].handler as (
      ctx: ExtensionContext,
    ) => Promise<void>;

    const ctx = makeCtx("");
    await handler(ctx);
    expect(service.open).toHaveBeenCalled();

    const shutdown = (pi.on as ReturnType<typeof vi.fn>).mock.calls.find(
      (args) => args[0] === "session_shutdown",
    )![1] as (event: unknown, ctx: unknown) => void;
    shutdown({ type: "session_shutdown" }, ctx);
    expect(service.close).toHaveBeenCalledOnce();
  });
});
