import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const fixtureDirectory = join(
  import.meta.dirname,
  "..",
  "..",
  "fixtures",
  "history",
);
const backslash = "\\";
const lf = "\n";
const crlf = "\r\n";

function readFixture(name: string): Buffer {
  return readFileSync(join(fixtureDirectory, name));
}

describe("shell history byte fixtures", () => {
  it("keeps the mixed Bash fixture byte-exact", () => {
    expect(readFixture("bash-mixed.history").toString("utf8")).toBe(
      '#1700000000\necho first\nplain echo\n#1700000010\necho "café"\n#1700000020\nfor f in a b; do\n  echo "$f"\ndone\n#1700000030\ngit status\n',
    );
  });

  it("keeps zsh metafied bytes and continuation markers byte-exact", () => {
    const expected = Buffer.concat([
      Buffer.from(
        ": 1700000000:0;echo first\necho plain\n: 1700000010:0;echo caf",
        "utf8",
      ),
      Buffer.from([0x83, 0xe3, 0x83, 0x89]),
      Buffer.from("\n: 1700000020:0;echo one", "utf8"),
      Buffer.from([0x5c, 0x0a]),
      Buffer.from("  echo two\ngit status\n", "utf8"),
    ]);

    expect(readFixture("zsh-extended-metafied.history")).toEqual(expected);
  });

  it("keeps the fish YAML-like escaping fixture byte-exact", () => {
    expect(readFixture("fish-yaml-like.history").toString("utf8")).toBe(
      "- cmd: echo first" +
        lf +
        "  when: 1700000000" +
        lf +
        "- cmd: echo café" +
        lf +
        "  when: 1700000010" +
        lf +
        "  paths:" +
        lf +
        "    - /tmp/café" +
        lf +
        "- cmd: echo one" +
        backslash +
        "n  echo two" +
        lf +
        "  when: 1700000020" +
        lf +
        "- cmd: echo C:" +
        backslash +
        backslash +
        "tmp" +
        lf +
        "  when: 1700000030" +
        lf,
    );
  });

  it("keeps the structured Nushell output fixture byte-exact", () => {
    const fixture = readFixture("nushell-structured-output.json").toString(
      "utf8",
    );

    expect(fixture).toBe(
      '["echo first","echo café","echo one' +
        backslash +
        'n  echo two","git status"]' +
        lf,
    );
    expect(JSON.parse(fixture)).toEqual([
      "echo first",
      "echo café",
      "echo one\n  echo two",
      "git status",
    ]);
  });

  it("keeps PowerShell CRLF and trailing-backtick continuations byte-exact", () => {
    expect(
      readFixture("powershell-consolehost-crlf.history").toString("utf8"),
    ).toBe(
      "Get-Process" +
        crlf +
        "echo café" +
        crlf +
        "Get-ChildItem -Path C:" +
        backslash +
        "Users`" +
        crlf +
        "    -Recurse" +
        crlf +
        "git status" +
        crlf,
    );
  });
});
