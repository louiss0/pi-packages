import { describe, expect, it } from "vitest";

import {
  flattenHistoryCommand,
  normalizeHistoryEntries,
} from "./history-entries";

describe("flattenHistoryCommand", () => {
  it("uses a visible line-break glyph for picker display text", () => {
    expect(flattenHistoryCommand("echo one\necho two")).toBe(
      "echo one ⏎ echo two",
    );
  });
});

describe("normalizeHistoryEntries", () => {
  it("returns entries newest-first without changing executable command text", () => {
    expect(
      normalizeHistoryEntries([
        { command: "echo oldest", ordinal: 1 },
        { command: "echo one\necho two", ordinal: 2 },
      ]),
    ).toEqual([
      {
        command: "echo one\necho two",
        displayText: "echo one ⏎ echo two",
      },
      {
        command: "echo oldest",
        displayText: "echo oldest",
      },
    ]);
  });

  it("caps the newest 200 raw entries before filtering", () => {
    const entries = [
      { command: "echo too-old", ordinal: 1 },
      ...Array.from({ length: 200 }, (_, index) => ({
        command: `pi command-${index}`,
        ordinal: index + 2,
      })),
    ];

    expect(normalizeHistoryEntries(entries)).toEqual([]);
  });

  it("omits blank entries and leading pi invocations case-insensitively", () => {
    expect(
      normalizeHistoryEntries([
        { command: "pi", ordinal: 1 },
        { command: " PI tools list", ordinal: 2 },
        { command: "pi.exe --help", ordinal: 3 },
        { command: "   \n\t", ordinal: 4 },
        { command: "pip install", ordinal: 5 },
        { command: "echo pi", ordinal: 6 },
      ]),
    ).toEqual([
      { command: "echo pi", displayText: "echo pi" },
      { command: "pip install", displayText: "pip install" },
    ]);
  });

  it("deduplicates trimmed command text case-sensitively and keeps the newest occurrence", () => {
    expect(
      normalizeHistoryEntries([
        { command: "git status", ordinal: 1 },
        { command: "echo middle", ordinal: 2 },
        { command: "  git status  ", ordinal: 3 },
        { command: "Git status", ordinal: 4 },
        { command: "git  status", ordinal: 5 },
      ]),
    ).toEqual([
      { command: "git  status", displayText: "git  status" },
      { command: "Git status", displayText: "Git status" },
      { command: "  git status  ", displayText: "git status" },
      { command: "echo middle", displayText: "echo middle" },
    ]);
  });

  it("orders by ordinal rather than array position", () => {
    expect(
      normalizeHistoryEntries([
        { command: "echo newest", ordinal: 20 },
        { command: "echo oldest", ordinal: 10 },
      ]).map((entry) => entry.command),
    ).toEqual(["echo newest", "echo oldest"]);
  });
});
