import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  parseZshHistoryBytes,
  resolveZshHistoryPath,
  ZshHistoryAdapter,
} from "./zsh-history";

const fixtureDirectory = join(
  import.meta.dirname,
  "..",
  "..",
  "fixtures",
  "history",
);

describe("resolveZshHistoryPath", () => {
  it("uses an exported HISTFILE when available", () => {
    expect(
      resolveZshHistoryPath({ HISTFILE: "/custom/zsh_history" }, "/home/user"),
    ).toBe("/custom/zsh_history");
  });

  it("falls back to .zsh_history in the home directory", () => {
    expect(resolveZshHistoryPath({}, "/home/user")).toBe(
      join("/home/user", ".zsh_history"),
    );
  });

  it("ignores a blank HISTFILE", () => {
    expect(resolveZshHistoryPath({ HISTFILE: "   " }, "/home/user")).toBe(
      join("/home/user", ".zsh_history"),
    );
  });
});

describe("parseZshHistoryBytes", () => {
  it("parses the mixed plain, extended, metafied, and multiline fixture", () => {
    const bytes = readFileSync(
      join(fixtureDirectory, "zsh-extended-metafied.history"),
    );

    expect(parseZshHistoryBytes(bytes)).toEqual({
      status: "available",
      entries: [
        { command: "echo first", ordinal: 1 },
        { command: "echo plain", ordinal: 2 },
        { command: "echo café", ordinal: 3 },
        { command: "echo one\n  echo two", ordinal: 4 },
        { command: "git status", ordinal: 5 },
      ],
      issues: [],
    });
  });

  it("parses plain lines as independent entries", () => {
    expect(
      parseZshHistoryBytes(Buffer.from("echo one\necho two\n")).entries,
    ).toEqual([
      { command: "echo one", ordinal: 1 },
      { command: "echo two", ordinal: 2 },
    ]);
  });

  it("keeps semicolons and colons inside extended commands", () => {
    expect(
      parseZshHistoryBytes(
        Buffer.from(": 1700000000:0;echo a:b;c\n: 1700000001:12;git status\n"),
      ).entries,
    ).toEqual([
      { command: "echo a:b;c", ordinal: 1 },
      { command: "git status", ordinal: 2 },
    ]);
  });

  it("removes the plain-history leading colon escape", () => {
    expect(
      parseZshHistoryBytes(Buffer.from("\\:wq\n\\:echo literal\n")).entries,
    ).toEqual([
      { command: ":wq", ordinal: 1 },
      { command: ":echo literal", ordinal: 2 },
    ]);
  });

  it.each([
    ["echo one\\\n  echo two\necho after\n", "echo one\n  echo two"],
    ["echo one\\\ntwo\\\nthree\necho after\n", "echo one\ntwo\nthree"],
    [
      ": 1700000000:0;echo one\\\n  echo two\necho after\n",
      "echo one\n  echo two",
    ],
    ["echo one\\\\\n  echo two\necho after\n", "echo one\\\n  echo two"],
  ])("reconstructs trailing-backslash multiline commands", (input, command) => {
    expect(parseZshHistoryBytes(Buffer.from(input)).entries).toEqual([
      { command, ordinal: 1 },
      { command: "echo after", ordinal: 2 },
    ]);
  });

  it.each([
    ["echo done\\ \necho after\n", "echo done\\"],
    ["echo done\\  \necho after\n", "echo done\\ "],
  ])(
    "removes zsh's protective trailing space after a backslash",
    (input, command) => {
      expect(parseZshHistoryBytes(Buffer.from(input)).entries).toEqual([
        { command, ordinal: 1 },
        { command: "echo after", ordinal: 2 },
      ]);
    },
  );

  it("decodes metafied bytes in plain entries", () => {
    const bytes = Buffer.concat([
      Buffer.from("echo "),
      Buffer.from([0x83, 0xe3, 0x83, 0x89]),
      Buffer.from("\n"),
    ]);

    expect(parseZshHistoryBytes(bytes).entries).toEqual([
      { command: "echo é", ordinal: 1 },
    ]);
  });

  it("omits a dangling continuation and reports it locally", () => {
    expect(
      parseZshHistoryBytes(Buffer.from("echo before\necho one\\\n")),
    ).toEqual({
      status: "available",
      entries: [{ command: "echo before", ordinal: 1 }],
      issues: [
        {
          kind: "malformed-entry",
          message: "Incomplete zsh history entry at line 2",
        },
      ],
    });
  });

  it("omits an extended entry with a malformed header and keeps later entries", () => {
    expect(
      parseZshHistoryBytes(
        Buffer.from(": 1700000000:0\necho after\n: bad:0;echo nope\n"),
      ),
    ).toEqual({
      status: "available",
      entries: [{ command: "echo after", ordinal: 1 }],
      issues: [
        {
          kind: "malformed-entry",
          message: "Malformed zsh history entry at line 1",
        },
        {
          kind: "malformed-entry",
          message: "Malformed zsh history entry at line 3",
        },
      ],
    });
  });

  it("omits an entry with a dangling metafied byte and keeps later entries", () => {
    const bytes = Buffer.concat([
      Buffer.from("echo before\n"),
      Buffer.from([0x83]),
      Buffer.from("\necho after\n"),
    ]);

    expect(parseZshHistoryBytes(bytes)).toEqual({
      status: "available",
      entries: [
        { command: "echo before", ordinal: 1 },
        { command: "echo after", ordinal: 2 },
      ],
      issues: [
        {
          kind: "malformed-entry",
          message: "Malformed zsh history entry at line 2",
        },
      ],
    });
  });

  it("accepts CRLF line endings", () => {
    expect(
      parseZshHistoryBytes(Buffer.from("echo one\r\necho two\r\n")).entries,
    ).toEqual([
      { command: "echo one", ordinal: 1 },
      { command: "echo two", ordinal: 2 },
    ]);
  });

  it("accepts CRLF multiline continuations", () => {
    expect(
      parseZshHistoryBytes(
        Buffer.from("echo one\\\r\n  echo two\r\necho after\r\n"),
      ).entries,
    ).toEqual([
      { command: "echo one\n  echo two", ordinal: 1 },
      { command: "echo after", ordinal: 2 },
    ]);
  });

  it("parses a final entry without a trailing newline", () => {
    expect(
      parseZshHistoryBytes(Buffer.from("echo one\necho two")).entries,
    ).toEqual([
      { command: "echo one", ordinal: 1 },
      { command: "echo two", ordinal: 2 },
    ]);
  });

  it("returns no entries for an empty history file", () => {
    expect(parseZshHistoryBytes(Buffer.alloc(0))).toEqual({
      status: "available",
      entries: [],
      issues: [],
    });
  });

  it("preserves ordinary trailing spaces", () => {
    expect(parseZshHistoryBytes(Buffer.from("echo done  \n")).entries).toEqual([
      { command: "echo done  ", ordinal: 1 },
    ]);
  });
});

describe("ZshHistoryAdapter", () => {
  it("reads entries through the zsh adapter interface", async () => {
    const bytes = readFileSync(
      join(fixtureDirectory, "zsh-extended-metafied.history"),
    );
    const adapter = new ZshHistoryAdapter({
      env: { HISTFILE: "/history/zsh_history" },
      homeDirectory: "/home/user",
      readFile: async (path) => {
        expect(path).toBe("/history/zsh_history");
        return bytes;
      },
    });

    const result = await adapter.readEntries();

    expect(adapter.family).toBe("zsh");
    expect(result.status).toBe("available");
    expect(result.entries).toHaveLength(5);
  });

  it("reports an unreadable history source as unavailable", async () => {
    const adapter = new ZshHistoryAdapter({
      env: { HISTFILE: "/missing/zsh_history" },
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
          message: "Zsh history is unavailable at /missing/zsh_history",
        },
      ],
    });
  });
});
