import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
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
});
