import { describe, expect, it } from "vitest";

import {
  ATUIN_EXTENSION_SETTING_DEFINITIONS,
  DEFAULT_ATUIN_EXTENSION_SETTINGS,
  resolveCompletionSettings,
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

describe("ATUIN_EXTENSION_SETTING_DEFINITIONS", () => {
  it("covers every tunable with ids matching the settings contract", () => {
    expect(ATUIN_EXTENSION_SETTING_DEFINITIONS.map((s) => s.id)).toEqual([
      "backend",
      "inlineCompletion",
      "triggerAfterChars",
      "excludeFailedInline",
      "maxInlineSuggestions",
    ]);
  });

  it("declares spec defaults as string defaultValue", () => {
    const byId = new Map(
      ATUIN_EXTENSION_SETTING_DEFINITIONS.map((s) => [s.id, s]),
    );
    expect(byId.get("backend")?.defaultValue).toBe("auto");
    expect(byId.get("inlineCompletion")?.defaultValue).toBe("true");
    expect(byId.get("triggerAfterChars")?.defaultValue).toBe("2");
    expect(byId.get("excludeFailedInline")?.defaultValue).toBe("true");
    expect(byId.get("maxInlineSuggestions")?.defaultValue).toBe("10");
  });
});

describe("resolveCompletionSettings", () => {
  it("returns spec defaults for empty input", () => {
    expect(resolveCompletionSettings({})).toEqual(
      DEFAULT_ATUIN_EXTENSION_SETTINGS.completion,
    );
  });

  it("parses explicit true/false and positive integers", () => {
    expect(
      resolveCompletionSettings({
        inlineCompletion: "false",
        triggerAfterChars: "4",
        excludeFailedInline: "false",
        maxInlineSuggestions: "25",
      }),
    ).toEqual({
      inlineCompletion: false,
      triggerAfterChars: 4,
      excludeFailedInline: false,
      maxInlineSuggestions: 25,
    });
  });

  it("falls back to defaults on unrecognized values", () => {
    expect(
      resolveCompletionSettings({
        inlineCompletion: "yes",
        triggerAfterChars: "0",
        excludeFailedInline: "1",
        maxInlineSuggestions: "many",
      }),
    ).toEqual(DEFAULT_ATUIN_EXTENSION_SETTINGS.completion);
  });
});
