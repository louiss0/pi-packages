import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  FishHistoryAdapter,
  parseFishHistoryBytes,
  resolveFishHistoryPath,
} from "./fish-history";

const fixtureDirectory = join(
  import.meta.dirname,
  "..",
  "..",
  "fixtures",
  "history",
);

describe("resolveFishHistoryPath", () => {
  it("uses the default fish data location and session", () => {
    expect(resolveFishHistoryPath({}, "/home/user")).toBe(
      join("/home/user", ".local", "share", "fish", "fish_history"),
    );
  });

  it("uses XDG_DATA_HOME when set", () => {
    expect(
      resolveFishHistoryPath({ XDG_DATA_HOME: "/custom/data" }, "/home/user"),
    ).toBe(join("/custom/data", "fish", "fish_history"));
  });

  it("falls back to the default data location for a blank XDG_DATA_HOME", () => {
    expect(resolveFishHistoryPath({ XDG_DATA_HOME: "   " }, "/home/user")).toBe(
      join("/home/user", ".local", "share", "fish", "fish_history"),
    );
  });

  it("uses the fish_history session name", () => {
    expect(
      resolveFishHistoryPath(
        { fish_history: "work", XDG_DATA_HOME: "/custom/data" },
        "/home/user",
      ),
    ).toBe(join("/custom/data", "fish", "work_history"));
  });

  it("treats the default session name as fish", () => {
    expect(
      resolveFishHistoryPath(
        { fish_history: "default", XDG_DATA_HOME: "/custom/data" },
        "/home/user",
      ),
    ).toBe(join("/custom/data", "fish", "fish_history"));
  });

  it("disables history for an empty fish_history session name", () => {
    expect(
      resolveFishHistoryPath(
        { fish_history: "", XDG_DATA_HOME: "/custom/data" },
        "/home/user",
      ),
    ).toBeNull();
  });

  it("falls back to the default session for an invalid session name", () => {
    expect(
      resolveFishHistoryPath(
        { fish_history: "not-valid", XDG_DATA_HOME: "/custom/data" },
        "/home/user",
      ),
    ).toBe(join("/custom/data", "fish", "fish_history"));
  });
});

describe("parseFishHistoryBytes", () => {
  it("parses the YAML-like fixture with fish escape decoding", () => {
    const bytes = readFileSync(
      join(fixtureDirectory, "fish-yaml-like.history"),
    );

    expect(parseFishHistoryBytes(bytes)).toEqual({
      status: "available",
      entries: [
        { command: "echo first", ordinal: 1 },
        { command: "echo café", ordinal: 2 },
        { command: "echo one\n  echo two", ordinal: 3 },
        { command: "echo C:\\tmp", ordinal: 4 },
      ],
      issues: [],
    });
  });

  it("ignores when, added_when, paths, and unknown metadata", () => {
    expect(
      parseFishHistoryBytes(
        Buffer.from(
          [
            "- cmd: echo first",
            "  when: 1700000000",
            "  added_when: 1600000000",
            "  custom: ignored",
            "  paths:",
            "    - /tmp/one",
            "    - /tmp/two",
            "- cmd: git status",
            "  when: 1700000001",
            "",
          ].join("\n"),
        ),
      ),
    ).toEqual({
      status: "available",
      entries: [
        { command: "echo first", ordinal: 1 },
        { command: "git status", ordinal: 2 },
      ],
      issues: [],
    });
  });

  it("decodes escaped newlines and backslashes without re-escaping literal text", () => {
    expect(
      parseFishHistoryBytes(
        Buffer.from(
          [
            "- cmd: echo one\\n  echo two",
            "- cmd: echo C:\\\\tmp",
            "- cmd: echo \\\\n",
            "",
          ].join("\n"),
        ),
      ).entries,
    ).toEqual([
      { command: "echo one\n  echo two", ordinal: 1 },
      { command: "echo C:\\tmp", ordinal: 2 },
      { command: "echo \\n", ordinal: 3 },
    ]);
  });

  it("trims leading whitespace after the cmd separator like fish", () => {
    expect(
      parseFishHistoryBytes(Buffer.from("- cmd:    echo spaced\n")).entries,
    ).toEqual([{ command: "echo spaced", ordinal: 1 }]);
  });

  it("truncates at unsupported escapes the way fish does", () => {
    expect(
      parseFishHistoryBytes(Buffer.from("- cmd: echo one\\tignored\n")).entries,
    ).toEqual([{ command: "echo one", ordinal: 1 }]);
  });

  it("ignores blank lines between blocks", () => {
    expect(
      parseFishHistoryBytes(
        Buffer.from("- cmd: echo first\n\n- cmd: echo second"),
      ).entries,
    ).toEqual([
      { command: "echo first", ordinal: 1 },
      { command: "echo second", ordinal: 2 },
    ]);
  });

  it("skips YAML compatibility directives", () => {
    expect(
      parseFishHistoryBytes(
        Buffer.from(
          ["%YAML 1.1", "---", "- cmd: echo first", "...", ""].join("\n"),
        ),
      ).entries,
    ).toEqual([{ command: "echo first", ordinal: 1 }]);
  });

  it("reports malformed records locally and keeps neighboring entries", () => {
    expect(
      parseFishHistoryBytes(
        Buffer.from(
          [
            "- cmd: echo before",
            "  when: 1700000000",
            "not a fish block",
            "- cmd",
            "  when: 1700000001",
            "- cmd: echo after",
            "  when: 1700000002",
            "",
          ].join("\n"),
        ),
      ),
    ).toEqual({
      status: "available",
      entries: [
        { command: "echo before", ordinal: 1 },
        { command: "echo after", ordinal: 2 },
      ],
      issues: [
        {
          kind: "malformed-entry",
          message: "Malformed fish history entry at line 3",
        },
        {
          kind: "malformed-entry",
          message: "Malformed fish history entry at line 4",
        },
      ],
    });
  });

  it("accepts CRLF line endings", () => {
    expect(
      parseFishHistoryBytes(
        Buffer.from(
          "- cmd: echo first\r\n  when: 1700000000\r\n- cmd: echo second\r\n",
        ),
      ).entries,
    ).toEqual([
      { command: "echo first", ordinal: 1 },
      { command: "echo second", ordinal: 2 },
    ]);
  });

  it("returns no entries for an empty history file", () => {
    expect(parseFishHistoryBytes(Buffer.alloc(0))).toEqual({
      status: "available",
      entries: [],
      issues: [],
    });
  });
});

describe("FishHistoryAdapter", () => {
  it("reads entries through the fish adapter interface", async () => {
    const bytes = readFileSync(
      join(fixtureDirectory, "fish-yaml-like.history"),
    );
    const adapter = new FishHistoryAdapter({
      env: { fish_history: "work", XDG_DATA_HOME: "/history/data" },
      homeDirectory: "/home/user",
      readFile: async (path) => {
        expect(path).toBe(join("/history/data", "fish", "work_history"));
        return bytes;
      },
    });

    const result = await adapter.readEntries();

    expect(adapter.family).toBe("fish");
    expect(result.status).toBe("available");
    expect(result.entries).toHaveLength(4);
  });

  it("reports an unreadable history source as unavailable", async () => {
    const adapter = new FishHistoryAdapter({
      env: { XDG_DATA_HOME: "/missing/data" },
      homeDirectory: "/home/user",
      readFile: async () => {
        throw new Error("missing");
      },
    });

    expect(await adapter.readEntries()).toEqual({
      status: "unavailable",
      entries: [],
      issues: [
        {
          kind: "source-unavailable",
          message: `Fish history is unavailable at ${join(
            "/missing/data",
            "fish",
            "fish_history",
          )}`,
        },
      ],
    });
  });

  it("reports disabled fish history as unavailable without reading a file", async () => {
    const adapter = new FishHistoryAdapter({
      env: { fish_history: "" },
      homeDirectory: "/home/user",
      readFile: async () => {
        throw new Error("should not read");
      },
    });

    expect(await adapter.readEntries()).toEqual({
      status: "unavailable",
      entries: [],
      issues: [
        {
          kind: "source-unavailable",
          message: "Fish history is disabled by fish_history",
        },
      ],
    });
  });
});
