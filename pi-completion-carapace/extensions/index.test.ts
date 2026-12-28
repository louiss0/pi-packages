import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import { BangCommandCompletionProvider } from "./carapace-completion";
import piCompletionCarapace from "./index";

describe("pi-completion-carapace extension", () => {
  it("registers the bang completion provider and prefetches commands on session start", () => {
    const exec = vi.fn(async () => ({
      stdout: "[]",
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    }));
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const pi = {
      exec,
      events: { emit: vi.fn() },
      registerShortcut: vi.fn(),
      on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(event, handler);
      }),
    } as unknown as ExtensionAPI;
    const addAutocompleteProvider = vi.fn();

    piCompletionCarapace(pi);
    const sessionStart = handlers.get("session_start");
    expect(sessionStart).toBeDefined();

    sessionStart?.({}, { ui: { addAutocompleteProvider } });

    expect(addAutocompleteProvider).toHaveBeenCalledTimes(1);
    const factory = addAutocompleteProvider.mock.calls[0]![0];
    const baseProvider = {
      getSuggestions: vi.fn(async () => null),
      applyCompletion: vi.fn(),
    };
    const provider = factory(baseProvider);
    factory(baseProvider);

    expect(provider).toBeInstanceOf(BangCommandCompletionProvider);
    expect(provider.triggerCharacters).toEqual(["!"]);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith("carapace", ["_carapace", "nushell", ""]);
  });
  it("registers the explicit shell profile setting", () => {
    const emit = vi.fn();
    const registerShortcut = vi.fn();
    const pi = {
      exec: vi.fn(),
      on: vi.fn(),
      registerShortcut,
      events: { emit },
    } as unknown as ExtensionAPI;

    piCompletionCarapace(pi);

    expect(registerShortcut).toHaveBeenCalledWith("ctrl+h", {
      description: "Show recent shell history",
      handler: expect.any(Function),
    });
    expect(emit).toHaveBeenCalledWith("pi-extension-settings:register", {
      name: "pi-completion-carapace",
      settings: [
        {
          id: "shellProfile",
          label: "Shell Profile",
          description:
            "Shell used for history matching and direct execution; auto strictly uses the detected launching shell",
          defaultValue: "auto",
          values: ["auto", "bash", "nushell", "powershell", "zsh", "fish"],
        },
        {
          id: "maxOutputLines",
          label: "Maximum Output Lines",
          description:
            "Maximum output lines before the full output is written to a temporary file",
          defaultValue: String(DEFAULT_MAX_LINES),
        },
        {
          id: "maxOutputBytes",
          label: "Maximum Output Bytes",
          description:
            "Maximum output bytes before the full output is written to a temporary file",
          defaultValue: String(DEFAULT_MAX_BYTES),
        },
      ],
    });
  });
});
