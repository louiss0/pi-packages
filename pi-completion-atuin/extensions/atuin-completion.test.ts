import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import type { CompletionProvider } from "../shared/completion/provider";
import type {
  CompletionService,
  CompletionServiceDeps,
  CreateCompletionServiceInput,
} from "../shared/completion/service";
import type { RankedCommand } from "../shared/history/types";
import { ATUIN_EXTENSION_SETTING_DEFINITIONS } from "../shared/settings";
import piAtuinCompletion from "./atuin-completion";

const BASE_PROVIDER: CompletionProvider = {
  getSuggestions: vi.fn(async () => null),
  applyCompletion: vi.fn(() => ({
    lines: [""],
    cursorLine: 0,
    cursorCol: 0,
  })),
};

function makePi() {
  const handlers = new Map<
    string,
    (event: unknown, ctx: ExtensionContext) => unknown
  >();
  const pi = {
    events: { emit: vi.fn(), on: vi.fn() },
    on: vi.fn(
      (
        event: string,
        handler: (event: unknown, ctx: ExtensionContext) => unknown,
      ) => {
        handlers.set(event, handler);
      },
    ),
    registerCommand: vi.fn(),
    registerShortcut: vi.fn(),
  } as unknown as ExtensionAPI;
  return { pi, handlers };
}

interface MockUi {
  addAutocompleteProvider: ReturnType<typeof vi.fn>;
  notify: ReturnType<typeof vi.fn>;
}

function makeCtx(mode: ExtensionContext["mode"] = "tui") {
  const ui: MockUi = {
    addAutocompleteProvider: vi.fn(),
    notify: vi.fn(),
  };
  return {
    cwd: "/work/project",
    mode,
    ui,
  } as unknown as ExtensionContext & { ui: MockUi };
}

function ranked(command: string): RankedCommand {
  return {
    command,
    representative: {
      id: "r1",
      timestampNs: 1n,
      durationNs: 1n,
      exit: 0,
      command,
      cwd: "/work/project",
      session: "s",
      hostname: "host:u",
      author: "u",
    },
    runs: 1,
    lastTimestampNs: 1n,
    cwdRuns: 0,
    score: 1,
  };
}

function makeService(
  overrides: Partial<CompletionService> = {},
): CompletionService {
  return {
    status: "ready",
    ignoredFilterModes: [],
    suggest: vi.fn(() => [ranked("git status")]),
    close: vi.fn(),
    ...overrides,
  };
}

function startSession(
  pi: ExtensionAPI,
  handlers: Map<string, (e: unknown, c: ExtensionContext) => unknown>,
  ctx: ExtensionContext,
) {
  const handler = handlers.get("session_start");
  expect(handler).toBeDefined();
  return handler!({ type: "session_start", reason: "startup" }, ctx);
}

function registeredProvider(
  ctx: ReturnType<typeof makeCtx>,
): CompletionProvider {
  const addProvider = ctx.ui.addAutocompleteProvider;
  expect(addProvider).toHaveBeenCalledOnce();
  const factory = addProvider.mock.calls[0]![0] as (
    current: CompletionProvider,
  ) => CompletionProvider;
  return factory(BASE_PROVIDER);
}

describe("piAtuinCompletion", () => {
  it("emits the complete shared settings list", () => {
    const { pi } = makePi();
    piAtuinCompletion(pi, {
      readSetting: () => undefined,
      createDeps: () => ({}) as CompletionServiceDeps,
      createService: () => makeService(),
    });
    const emit = pi.events.emit as ReturnType<typeof vi.fn>;
    expect(emit).toHaveBeenCalledWith(
      "pi-extension-settings:register",
      expect.objectContaining({ name: "pi-completion-atuin" }),
    );
    const payload = emit.mock.calls.find(
      ([event]) => event === "pi-extension-settings:register",
    )![1] as { settings: { id: string }[] };
    expect(payload.settings.map((s) => s.id)).toEqual(
      ATUIN_EXTENSION_SETTING_DEFINITIONS.map((s) => s.id),
    );
    expect(payload.settings.map((s) => s.id)).toEqual([
      "backend",
      "inlineCompletion",
      "triggerAfterChars",
      "excludeFailedInline",
      "maxInlineSuggestions",
    ]);
  });

  it("creates the service with the resolved backend on session_start", () => {
    const { pi, handlers } = makePi();
    const seen: CreateCompletionServiceInput[] = [];
    piAtuinCompletion(pi, {
      readSetting: (_name, id, fallback) =>
        id === "backend" ? "cli" : fallback,
      createDeps: () => ({}) as CompletionServiceDeps,
      createService: (input) => {
        seen.push(input);
        return makeService({ status: "unavailable", detail: "cli" });
      },
    });
    const ctx = makeCtx();
    startSession(pi, handlers, ctx);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.backend).toBe("cli");
    expect(ctx.ui.addAutocompleteProvider).toHaveBeenCalledOnce();
  });

  it("warns once when filter values were ignored", () => {
    const { pi, handlers } = makePi();
    piAtuinCompletion(pi, {
      readSetting: () => undefined,
      createDeps: () => ({}) as CompletionServiceDeps,
      createService: () => makeService({ ignoredFilterModes: ["bogus-mode"] }),
    });
    const ctx = makeCtx();
    startSession(pi, handlers, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("bogus-mode"),
      "warning",
    );
  });

  it("routes the filter warning to stderr in headless modes", () => {
    const { pi, handlers } = makePi();
    const stderrSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    piAtuinCompletion(pi, {
      readSetting: () => undefined,
      createDeps: () => ({}) as CompletionServiceDeps,
      createService: () => makeService({ ignoredFilterModes: ["bogus-mode"] }),
    });
    const ctx = makeCtx("print");
    startSession(pi, handlers, ctx);
    // print/json stdout is the machine-readable event stream and rpc
    // stdout is the protocol stream — ui.notify must stay untouched.
    expect(ctx.ui.notify).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining("bogus-mode"),
    );
  });

  it("closes the previous session's service on a repeated session_start", () => {
    const { pi, handlers } = makePi();
    const first = makeService();
    const second = makeService();
    const services = [first, second];
    piAtuinCompletion(pi, {
      readSetting: () => undefined,
      createDeps: () => ({}) as CompletionServiceDeps,
      createService: () => services.shift()!,
    });
    startSession(pi, handlers, makeCtx());
    startSession(pi, handlers, makeCtx());
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).not.toHaveBeenCalled();
  });

  it("closes the service on session_shutdown", () => {
    const { pi, handlers } = makePi();
    const service = makeService();
    piAtuinCompletion(pi, {
      readSetting: () => undefined,
      createDeps: () => ({}) as CompletionServiceDeps,
      createService: () => service,
    });
    startSession(pi, handlers, makeCtx());
    const shutdown = handlers.get("session_shutdown");
    expect(shutdown).toBeDefined();
    shutdown!({ type: "session_shutdown", reason: "quit" }, makeCtx());
    expect(service.close).toHaveBeenCalledOnce();
  });

  it("reads completion settings at use time through the provider", async () => {
    const { pi, handlers } = makePi();
    const settings: Record<string, string> = {};
    piAtuinCompletion(pi, {
      readSetting: (_name, id, fallback) => settings[id] ?? fallback,
      createDeps: () => ({}) as CompletionServiceDeps,
      createService: () => makeService(),
    });
    const ctx = makeCtx();
    startSession(pi, handlers, ctx);
    const provider = registeredProvider(ctx);

    // Defaults: inline enabled, trigger after 2 chars → "!git" qualifies
    // and the ready service's ranked command is suggested.
    const enabled = await provider.getSuggestions(["!git"], 0, 4, {
      signal: new AbortController().signal,
    });
    expect(enabled?.items.map((i) => i.value)).toEqual(["git status"]);
    expect(BASE_PROVIDER.getSuggestions).not.toHaveBeenCalled();

    // Disabling inline completion delegates to the base provider.
    settings["inlineCompletion"] = "false";
    const disabled = await provider.getSuggestions(["!git"], 0, 4, {
      signal: new AbortController().signal,
    });
    expect(disabled).toBeNull(); // base provider returns null
    expect(BASE_PROVIDER.getSuggestions).toHaveBeenCalled();
  });
});
