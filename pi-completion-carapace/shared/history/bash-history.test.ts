import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  BashHistoryAdapter,
  parseBashHistoryBytes,
  resolveBashHistoryPath,
} from "./bash-history";

const fixtureDirectory = join(
  import.meta.dirname,
  "..",
  "..",
  "fixtures",
  "history",
);

describe("resolveBashHistoryPath", () => {
  it("uses an exported HISTFILE when available", () => {
    expect(
      resolveBashHistoryPath({ HISTFILE: "/custom/history" }, "/home/user"),
    ).toBe("/custom/history");
  });

  it("falls back to .bash_history in the home directory", () => {
    expect(resolveBashHistoryPath({}, "/home/user")).toBe(
      join("/home/user", ".bash_history"),
    );
  });
});

describe("parseBashHistoryBytes", () => {
  it("parses mixed plaintext and timestamped fixture entries with multiline reconstruction", () => {
    const bytes = readFileSync(join(fixtureDirectory, "bash-mixed.history"));

    expect(parseBashHistoryBytes(bytes)).toEqual({
      status: "available",
      entries: [
        { command: "echo first", ordinal: 1 },
        { command: "plain echo", ordinal: 2 },
        { command: 'echo "café"', ordinal: 3 },
        {
          command: 'for f in a b; do\n  echo "$f"\ndone',
          ordinal: 4,
        },
        { command: "git status", ordinal: 5 },
      ],
      issues: [],
    });
  });
  it("parses plain lines as independent entries", () => {
    expect(
      parseBashHistoryBytes(Buffer.from("echo one\necho two\n")).entries,
    ).toEqual([
      { command: "echo one", ordinal: 1 },
      { command: "echo two", ordinal: 2 },
    ]);
  });

  it("ignores only plausible epoch timestamp markers", () => {
    expect(
      parseBashHistoryBytes(Buffer.from("#123\n#1700000000\necho after\n"))
        .entries,
    ).toEqual([
      { command: "#123", ordinal: 1 },
      { command: "echo after", ordinal: 2 },
    ]);
  });

  it.each([
    ['echo "first\nsecond"\necho after\n', 'echo "first\nsecond"'],
    ["echo 'first\nsecond'\necho after\n", "echo 'first\nsecond'"],
    [
      "echo `echo first\necho second`\necho after\n",
      "echo `echo first\necho second`",
    ],
    [
      'echo "`echo first\necho second`"\necho after\n',
      'echo "`echo first\necho second`"',
    ],
    ['echo "first\\\nsecond"\necho after\n', 'echo "first\\\nsecond"'],
  ])(
    "reconstructs quoted or command-substitution multiline commands",
    (input, command) => {
      expect(parseBashHistoryBytes(Buffer.from(input)).entries).toEqual([
        { command, ordinal: 1 },
        { command: "echo after", ordinal: 2 },
      ]);
    },
  );

  it("reconstructs trailing-backslash continuations", () => {
    expect(
      parseBashHistoryBytes(Buffer.from("echo one\\\n  echo two\necho after\n"))
        .entries,
    ).toEqual([
      { command: "echo one\\\n  echo two", ordinal: 1 },
      { command: "echo after", ordinal: 2 },
    ]);
  });

  it.each([
    [
      "if true\nthen\n  echo yes\nfi\necho after\n",
      "if true\nthen\n  echo yes\nfi",
    ],
    [
      'while read -r line\ndo\n  echo "$line"\ndone\necho after\n',
      'while read -r line\ndo\n  echo "$line"\ndone',
    ],
    [
      'case "$1" in\n  a) echo a ;;\n  *) echo other ;;\nesac\necho after\n',
      'case "$1" in\n  a) echo a ;;\n  *) echo other ;;\nesac',
    ],
  ])("reconstructs compound commands", (input, command) => {
    expect(parseBashHistoryBytes(Buffer.from(input)).entries).toEqual([
      { command, ordinal: 1 },
      { command: "echo after", ordinal: 2 },
    ]);
  });

  it.each([
    ["echo one |\necho two\necho after\n", "echo one |\necho two"],
    ["echo one &&\necho two\necho after\n", "echo one &&\necho two"],
    ["echo hi >\nout.txt\necho after\n", "echo hi >\nout.txt"],
    ["(echo one\necho two)\necho after\n", "(echo one\necho two)"],
    ["{\necho one\n}\necho after\n", "{\necho one\n}"],
    ["echo $(echo one\necho two)\necho after\n", "echo $(echo one\necho two)"],
    ["echo one |\n\necho two\necho after\n", "echo one |\n\necho two"],
  ])("reconstructs operator and grouping continuations", (input, command) => {
    expect(parseBashHistoryBytes(Buffer.from(input)).entries).toEqual([
      { command, ordinal: 1 },
      { command: "echo after", ordinal: 2 },
    ]);
  });

  it("does not treat quoted or escaped keywords as shell structure", () => {
    expect(
      parseBashHistoryBytes(
        Buffer.from("echo \"if\"\necho 'done'\necho \\if\necho after\n"),
      ).entries,
    ).toEqual([
      { command: 'echo "if"', ordinal: 1 },
      { command: "echo 'done'", ordinal: 2 },
      { command: "echo \\if", ordinal: 3 },
      { command: "echo after", ordinal: 4 },
    ]);
  });

  it("reconstructs a simple heredoc command", () => {
    expect(
      parseBashHistoryBytes(
        Buffer.from("cat <<EOF\nhello $name\nEOF\necho after\n"),
      ).entries,
    ).toEqual([
      { command: "cat <<EOF\nhello $name\nEOF", ordinal: 1 },
      { command: "echo after", ordinal: 2 },
    ]);
  });

  it.each([
    ["cat <<EOF\nif\nEOF\necho after\n", "cat <<EOF\nif\nEOF"],
    [
      'cat <<EOF\n"unterminated\nEOF\necho after\n',
      'cat <<EOF\n"unterminated\nEOF',
    ],
    ["cat <<'EOF'\nbody\nEOF\necho after\n", "cat <<'EOF'\nbody\nEOF"],
    ["cat <<-EOF\n\tbody\n\tEOF\necho after\n", "cat <<-EOF\n\tbody\n\tEOF"],
  ])(
    "reconstructs heredocs without parsing body text as shell syntax",
    (input, command) => {
      expect(parseBashHistoryBytes(Buffer.from(input)).entries).toEqual([
        { command, ordinal: 1 },
        { command: "echo after", ordinal: 2 },
      ]);
    },
  );

  it("reports a heredoc missing its delimiter as malformed", () => {
    expect(parseBashHistoryBytes(Buffer.from("cat <<EOF\nbody\n"))).toEqual({
      status: "available",
      entries: [],
      issues: [
        {
          kind: "malformed-entry",
          message: "Incomplete Bash history entry at line 1",
        },
      ],
    });
  });

  it("omits an incomplete trailing entry and reports it locally", () => {
    expect(
      parseBashHistoryBytes(Buffer.from('echo before\necho "unterminated\n')),
    ).toEqual({
      status: "available",
      entries: [{ command: "echo before", ordinal: 1 }],
      issues: [
        {
          kind: "malformed-entry",
          message: "Incomplete Bash history entry at line 2",
        },
      ],
    });
  });

  it("recovers valid entries after an incomplete timestamped entry", () => {
    expect(
      parseBashHistoryBytes(
        Buffer.from(
          '#1700000000\necho "unterminated\n#1700000010\necho after\n',
        ),
      ),
    ).toEqual({
      status: "available",
      entries: [{ command: "echo after", ordinal: 1 }],
      issues: [
        {
          kind: "malformed-entry",
          message: "Incomplete Bash history entry at line 2",
        },
      ],
    });
  });

  it("accepts CRLF line endings", () => {
    expect(
      parseBashHistoryBytes(Buffer.from("echo one\r\necho two\r\n")).entries,
    ).toEqual([
      { command: "echo one", ordinal: 1 },
      { command: "echo two", ordinal: 2 },
    ]);
  });
});

describe("BashHistoryAdapter", () => {
  it("reads entries through the Bash adapter interface", async () => {
    const bytes = readFileSync(join(fixtureDirectory, "bash-mixed.history"));
    const adapter = new BashHistoryAdapter({
      env: { HISTFILE: "/history/bash" },
      homeDirectory: "/home/user",
      readFile: async (path) => {
        expect(path).toBe("/history/bash");
        return bytes;
      },
    });

    const result = await adapter.readEntries();

    expect(adapter.family).toBe("bash");
    expect(result.status).toBe("available");
    expect(result.entries).toHaveLength(5);
  });

  it("reports an unreadable history source as unavailable", async () => {
    const adapter = new BashHistoryAdapter({
      env: { HISTFILE: "/missing/history" },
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
          message: "Bash history is unavailable at /missing/history",
        },
      ],
    });
  });
});
