import { describe, expect, it } from "vitest";

import {
  DEFAULT_ATUIN_EXTENSION_SETTINGS,
  type AtuinBackend,
} from "./settings";

describe("DEFAULT_ATUIN_EXTENSION_SETTINGS", () => {
  it("defaults the backend to auto", () => {
    const backend: AtuinBackend = DEFAULT_ATUIN_EXTENSION_SETTINGS.backend;
    expect(backend).toBe("auto");
  });

  it("enables inline completion with spec-fixed tuning defaults", () => {
    expect(DEFAULT_ATUIN_EXTENSION_SETTINGS.completion).toEqual({
      inlineCompletion: true,
      triggerAfterChars: 2,
      excludeFailedInline: true,
      maxInlineSuggestions: 10,
    });
  });

  it("defaults history filters to upstream behaviour", () => {
    expect(DEFAULT_ATUIN_EXTENSION_SETTINGS.history).toEqual({
      historyFilter: [],
      cwdFilter: [],
      secretsFilter: true,
      stripTrailingWhitespace: true,
      storeFailed: true,
    });
  });
});
