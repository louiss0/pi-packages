import { describe, expect, it, vi } from "vitest";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { CompletionServiceDeps } from "../shared/completion/service";
import type {
  HistoryDeleteOutcome,
  HistoryDeleter,
} from "../shared/history/delete";
import type { HistoryEntry } from "../shared/history/types";
import type { PickerCorpus } from "../shared/picker/corpus";
import { buildPickerRow } from "../shared/picker/rows";
import type { PickerService, PickerSession } from "../shared/picker/service";
import { makeExtensionApi } from "../test/pi-mock";
import piAtuinHistory from "./atuin-history";
import {
  AtuinHistoryPicker,
  createAtuinHistoryPickerController,
  type AtuinHistoryPickerDependencies,
  type AtuinPickerActions,
  type AtuinPickerTheme,
  type AtuinPickerTui,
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

/** Multi-row session for delete-chord tests (ids are opaque strings). */
function fakeSessionRows(ids: string[]): PickerSession {
  const rows = ids.map((id, i) =>
    buildPickerRow(
      entry({ id, command: `cmd-${id}`, timestampNs: NOW_NS - BigInt(i) }),
      { host: "testhost" },
    ),
  );
  const corpus: PickerCorpus = {
    rows,
    byId: new Map(rows.map((row) => [row.id, row])),
    ids: [...ids],
  };
  return {
    corpus,
    searcher: { find: async () => [...corpus.ids] },
    homeDir: "/home/u",
    nowNs: NOW_NS,
  };
}

const PICKER_THEME: AtuinPickerTheme = {
  bold: (text) => text,
  fg: (_color, text) => text,
};

const PICKER_TUI: AtuinPickerTui = { requestRender: () => undefined };

/** Raw terminal bytes for the chord keys (real `matchesKey` input). */
const CTRL_A = "\x01";
const ESCAPE = "\x1b";

function makePicker(
  session: PickerSession,
  actions?: AtuinPickerActions,
): { picker: AtuinHistoryPicker; done: ReturnType<typeof vi.fn> } {
  const done = vi.fn();
  const picker = new AtuinHistoryPicker(
    session,
    PICKER_THEME,
    PICKER_TUI,
    done,
    actions,
  );
  return { picker, done };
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

describe("AtuinHistoryPicker delete chord (ctrl+a d)", () => {
  it("deletes exactly the highlighted row and drops it from items + corpus", () => {
    const session = fakeSessionRows(["row-a", "row-b", "row-c"]);
    const deleteEntry = vi.fn(() => true);
    const { picker } = makePicker(session, { deleteEntry });

    picker.handleInput(CTRL_A);
    picker.handleInput("d");

    expect(deleteEntry).toHaveBeenCalledTimes(1);
    expect(deleteEntry).toHaveBeenCalledWith("row-a");
    // Exactly one row removed — the other two remain, order preserved.
    expect(session.corpus.ids).toEqual(["row-b", "row-c"]);
    expect(session.corpus.byId.has("row-a")).toBe(false);
    expect(picker.value).toBe("row-b");
  });

  it("'d' without the chord only filters — nothing is deleted", () => {
    const session = fakeSessionRows(["row-a"]);
    const deleteEntry = vi.fn(() => true);
    const { picker } = makePicker(session, { deleteEntry });

    picker.handleInput("d");

    expect(deleteEntry).not.toHaveBeenCalled();
    expect(session.corpus.ids).toEqual(["row-a"]);
    // The key reached the filter, not the chord: selection is pending
    // until the async matcher resolves.
    expect(picker.value).toBe("");
  });

  it("ctrl+a then a non-d key disarms without deleting", () => {
    const session = fakeSessionRows(["row-a", "row-b"]);
    const deleteEntry = vi.fn(() => true);
    const { picker } = makePicker(session, { deleteEntry });

    picker.handleInput(CTRL_A);
    picker.handleInput("x");
    picker.handleInput("d");

    expect(deleteEntry).not.toHaveBeenCalled();
    expect(session.corpus.ids).toEqual(["row-a", "row-b"]);
  });

  it("a failed delete keeps the row in the picker and corpus", () => {
    const session = fakeSessionRows(["row-a", "row-b"]);
    const deleteEntry = vi.fn(() => false);
    const { picker } = makePicker(session, { deleteEntry });

    picker.handleInput(CTRL_A);
    picker.handleInput("d");

    expect(deleteEntry).toHaveBeenCalledWith("row-a");
    expect(session.corpus.ids).toEqual(["row-a", "row-b"]);
    expect(picker.value).toBe("row-a");
  });

  it("drops the row only after an async deleteEntry resolves true", async () => {
    const session = fakeSessionRows(["row-a", "row-b"]);
    let resolveDelete: ((removed: boolean) => void) | undefined;
    const deleteEntry = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const { picker } = makePicker(session, { deleteEntry });

    picker.handleInput(CTRL_A);
    picker.handleInput("d");

    expect(deleteEntry).toHaveBeenCalledWith("row-a");
    // Pending: the row stays visible until the outcome resolves.
    expect(session.corpus.ids).toEqual(["row-a", "row-b"]);

    resolveDelete!(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.corpus.ids).toEqual(["row-b"]);
    expect(session.corpus.byId.has("row-a")).toBe(false);
  });

  it("keeps the row when an async deleteEntry resolves false", async () => {
    const session = fakeSessionRows(["row-a", "row-b"]);
    let resolveDelete: ((removed: boolean) => void) | undefined;
    const deleteEntry = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const { picker } = makePicker(session, { deleteEntry });

    picker.handleInput(CTRL_A);
    picker.handleInput("d");
    resolveDelete!(false);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(session.corpus.ids).toEqual(["row-a", "row-b"]);
    expect(picker.value).toBe("row-a");
  });

  it("is inert when no deleteEntry action is provided", () => {
    const session = fakeSessionRows(["row-a"]);
    const { picker } = makePicker(session);

    picker.handleInput(CTRL_A);
    picker.handleInput("d");

    expect(session.corpus.ids).toEqual(["row-a"]);
    // Without actions every key falls through to the built-in handling —
    // "d" becomes filter text and selection is pending the matcher.
    expect(picker.value).toBe("");
  });

  it("supports repeated chords — each deletes the then-highlighted row", () => {
    const session = fakeSessionRows(["row-a", "row-b"]);
    const deleteEntry = vi.fn(() => true);
    const { picker } = makePicker(session, { deleteEntry });

    picker.handleInput(CTRL_A);
    picker.handleInput("d");
    picker.handleInput(CTRL_A);
    picker.handleInput("d");

    expect(deleteEntry).toHaveBeenNthCalledWith(1, "row-a");
    expect(deleteEntry).toHaveBeenNthCalledWith(2, "row-b");
    expect(session.corpus.ids).toEqual([]);
    expect(session.corpus.byId.size).toBe(0);
  });
});

type CustomPickerFactory = (
  tui: AtuinPickerTui,
  theme: AtuinPickerTheme,
  keybindings: unknown,
  done: (value: string | null) => void,
) => AtuinHistoryPicker;

/**
 * Replace `ctx.ui.custom` with a driver that instantiates the REAL picker
 * factory `presentAtuinHistoryPicker` supplies, feeds it `keys`, and lets
 * the picker's own escape handling resolve the overlay promise.
 */
function driveRealPicker(
  ctx: ExtensionContext & { ui: MockUi },
  keys: readonly string[],
): void {
  ctx.ui.custom = vi.fn((factory: unknown, _options: unknown) => {
    return new Promise<string | null>((resolve) => {
      const makePicker = factory as CustomPickerFactory;
      const picker = makePicker(PICKER_TUI, PICKER_THEME, undefined, resolve);
      for (const key of keys) picker.handleInput(key);
    });
  }) as unknown as typeof ctx.ui.custom;
}

function fakeDeleter(
  outcome: HistoryDeleteOutcome,
): HistoryDeleter & { deleteEntry: ReturnType<typeof vi.fn> } {
  return {
    status: "ready",
    deleteEntry: vi.fn(async () => outcome),
    close: vi.fn(),
  };
}

describe("picker delete wiring (controller → deleter)", () => {
  it("ctrl+a d deletes via the deleter, notifies, and drops the corpus row", async () => {
    const session = fakeSession();
    const deleter = fakeDeleter({ status: "deleted" });
    const ctx = makeCtx("");
    driveRealPicker(ctx, [CTRL_A, "d", ESCAPE]);
    const controller = createAtuinHistoryPickerController(
      makeDeps({
        createService: () => fakeService(session),
        createDeleter: () => deleter,
      }),
    );

    await controller.open(ctx);

    expect(deleter.deleteEntry).toHaveBeenCalledWith("e1");
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("deleted"),
      "info",
    );
    expect(session.corpus.ids).toEqual([]);
    expect(session.corpus.byId.size).toBe(0);
  });

  it("a blocked outcome warns visibly and keeps the row", async () => {
    const session = fakeSession();
    const deleter = fakeDeleter({
      status: "blocked",
      detail: "Atuin daemon (pid 9) is running",
    });
    const ctx = makeCtx("");
    driveRealPicker(ctx, [CTRL_A, "d", ESCAPE]);
    const controller = createAtuinHistoryPickerController(
      makeDeps({
        createService: () => fakeService(session),
        createDeleter: () => deleter,
      }),
    );

    await controller.open(ctx);

    expect(deleter.deleteEntry).toHaveBeenCalledWith("e1");
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("daemon"),
      "warning",
    );
    expect(session.corpus.ids).toEqual(["e1"]);
  });

  it("an unavailable outcome warns without deleting", async () => {
    const session = fakeSession();
    const deleter = fakeDeleter({
      status: "unavailable",
      detail: "history deletion unavailable — no Atuin session",
    });
    const ctx = makeCtx("");
    driveRealPicker(ctx, [CTRL_A, "d", ESCAPE]);
    const controller = createAtuinHistoryPickerController(
      makeDeps({
        createService: () => fakeService(session),
        createDeleter: () => deleter,
      }),
    );

    await controller.open(ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("unavailable"),
      "warning",
    );
    expect(session.corpus.ids).toEqual(["e1"]);
  });

  it("a failed outcome reports an error and keeps the row", async () => {
    const session = fakeSession();
    const deleter = fakeDeleter({
      status: "failed",
      detail: "records.db is locked",
    });
    const ctx = makeCtx("");
    driveRealPicker(ctx, [CTRL_A, "d", ESCAPE]);
    const controller = createAtuinHistoryPickerController(
      makeDeps({
        createService: () => fakeService(session),
        createDeleter: () => deleter,
      }),
    );

    await controller.open(ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("failed to delete"),
      "error",
    );
    expect(session.corpus.ids).toEqual(["e1"]);
  });

  it("creates the deleter lazily — only when the chord fires", async () => {
    const session = fakeSession();
    const deleter = fakeDeleter({ status: "deleted" });
    const createDeleter = vi.fn(() => deleter);
    const ctx = makeCtx("");
    // Open and dismiss the picker without ever pressing the chord.
    driveRealPicker(ctx, [ESCAPE]);
    const controller = createAtuinHistoryPickerController(
      makeDeps({
        createService: () => fakeService(session),
        createDeleter,
      }),
    );

    await controller.open(ctx);
    expect(createDeleter).not.toHaveBeenCalled();
  });

  it("closes the deleter together with the picker service", async () => {
    const session = fakeSession();
    const deleter = fakeDeleter({ status: "deleted" });
    const ctx = makeCtx("");
    driveRealPicker(ctx, [CTRL_A, "d", ESCAPE]);
    const controller = createAtuinHistoryPickerController(
      makeDeps({
        createService: () => fakeService(session),
        createDeleter: () => deleter,
      }),
    );

    await controller.open(ctx);
    expect(deleter.deleteEntry).toHaveBeenCalled();
    controller.close();
    expect(deleter.close).toHaveBeenCalledOnce();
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
