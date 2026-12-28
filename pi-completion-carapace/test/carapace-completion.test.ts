import { execFile } from "node:child_process";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";

import piCarapaceCompletion from "../extensions/carapace-completion";
import { BangCommandCompletionProvider } from "../shared/completion/provider";

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
}));

const mockedExecFile = vi.mocked(execFile);

function baseProvider(): AutocompleteProvider {
  return {
    getSuggestions: vi.fn(async () => null),
    applyCompletion: vi.fn((lines, cursorLine, cursorCol) => ({
      lines,
      cursorLine,
      cursorCol,
    })),
    shouldTriggerFileCompletion: vi.fn(() => true),
  };
}

function extensionHarness(exec: ReturnType<typeof vi.fn>) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const emit = vi.fn();
  const registerShortcut = vi.fn();
  const pi = {
    exec,
    events: { emit },
    registerShortcut,
    on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(event, handler);
    }),
  } as unknown as ExtensionAPI;
  return { pi, handlers, emit, registerShortcut };
}

describe("carapace completion entrypoint", () => {
  it("registers the bang completion provider and prefetches commands on session start", () => {
    const exec = vi.fn(async () => ({
      stdout: "[]",
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    }));
    const { pi, handlers, emit, registerShortcut } = extensionHarness(exec);
    const addAutocompleteProvider = vi.fn();

    piCarapaceCompletion(pi);
    const sessionStart = handlers.get("session_start");
    expect(sessionStart).toBeDefined();
    expect(emit).not.toHaveBeenCalled();
    expect(registerShortcut).not.toHaveBeenCalled();

    sessionStart?.({}, { cwd: "/project", ui: { addAutocompleteProvider } });

    expect(addAutocompleteProvider).toHaveBeenCalledTimes(1);
    const factory = addAutocompleteProvider.mock.calls[0]![0];
    const current = baseProvider();
    const provider = factory(current);

    expect(provider).toBeInstanceOf(BangCommandCompletionProvider);
    expect(provider.triggerCharacters).toEqual(["!"]);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith("carapace", ["_carapace", "nushell", ""]);
  });

  it("adapts pi.exec to Carapace and uses the environment fallback for argument completion", async () => {
    mockedExecFile.mockReset();
    mockedExecFile.mockImplementation(((
      _file: string,
      _args: readonly string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      callback(
        null,
        JSON.stringify([{ value: "checkout ", display: "checkout" }]),
        "",
      );
    }) as unknown as typeof execFile);
    const exec = vi.fn(async () => ({
      stdout: JSON.stringify([{ value: "git", display: "git" }]),
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    }));
    const { pi, handlers } = extensionHarness(exec);
    const addAutocompleteProvider = vi.fn();

    piCarapaceCompletion(pi);
    handlers.get("session_start")?.(
      {},
      { cwd: "/project", ui: { addAutocompleteProvider } },
    );
    const factory = addAutocompleteProvider.mock.calls[0]![0];
    const provider = factory(baseProvider()) as BangCommandCompletionProvider;

    const suggestions = await provider.getSuggestions(["!git che"], 0, 8, {
      signal: new AbortController().signal,
      force: true,
    });

    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith("carapace", ["_carapace", "nushell", ""]);
    expect(mockedExecFile).toHaveBeenCalledWith(
      "carapace",
      ["git", "nushell", "git", "che"],
      expect.objectContaining({
        cwd: "/project",
        env: expect.objectContaining({ CARAPACE_UNFILTERED: "1" }),
        signal: expect.any(AbortSignal),
        encoding: "utf8",
        windowsHide: true,
      }),
      expect.any(Function),
    );
    expect(suggestions?.items.map((item) => item.value)).toEqual(["checkout "]);
  });

  it("maps environment fallback process errors into empty argument candidates", async () => {
    mockedExecFile.mockReset();
    mockedExecFile.mockImplementation(((
      _file: string,
      _args: readonly string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      callback(
        Object.assign(new Error("carapace failed"), { code: "ENOENT" }),
        "",
        "missing",
      );
    }) as unknown as typeof execFile);
    const exec = vi.fn(async () => ({
      stdout: "[]",
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    }));
    const { pi, handlers } = extensionHarness(exec);
    const addAutocompleteProvider = vi.fn();

    piCarapaceCompletion(pi);
    handlers.get("session_start")?.(
      {},
      { cwd: "/project", ui: { addAutocompleteProvider } },
    );
    const provider = addAutocompleteProvider.mock.calls[0]![0](
      baseProvider(),
    ) as BangCommandCompletionProvider;

    await expect(
      provider.getSuggestions(["!git che"], 0, 8, {
        signal: new AbortController().signal,
        force: true,
      }),
    ).resolves.toBeNull();
  });
});
