import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  parsePowerShellHistoryBytes,
  PowerShellHistoryAdapter,
  resolvePowerShellHistoryPath,
} from "./powershell-history";

const fixtureDirectory = join(
  import.meta.dirname,
  "..",
  "..",
  "fixtures",
  "history",
);

describe("resolvePowerShellHistoryPath", () => {
  it("uses APPDATA on Windows", () => {
    expect(
      resolvePowerShellHistoryPath(
        { APPDATA: "C:/Users/user/AppData/Roaming" },
        "/home/user",
        "windows",
      ),
    ).toBe(
      join(
        "C:/Users/user/AppData/Roaming",
        "Microsoft",
        "Windows",
        "PowerShell",
        "PSReadLine",
        "ConsoleHost_history.txt",
      ),
    );
  });

  it("falls back to the home AppData path on Windows", () => {
    expect(resolvePowerShellHistoryPath({}, "/home/user", "windows")).toBe(
      join(
        "/home/user",
        "AppData",
        "Roaming",
        "Microsoft",
        "Windows",
        "PowerShell",
        "PSReadLine",
        "ConsoleHost_history.txt",
      ),
    );
  });

  it("uses XDG_DATA_HOME on non-Windows platforms", () => {
    expect(
      resolvePowerShellHistoryPath(
        { XDG_DATA_HOME: "/custom/data" },
        "/home/user",
        "posix",
      ),
    ).toBe(
      join(
        "/custom/data",
        "powershell",
        "PSReadLine",
        "ConsoleHost_history.txt",
      ),
    );
  });

  it("falls back to the local share path on non-Windows platforms", () => {
    expect(resolvePowerShellHistoryPath({}, "/home/user", "posix")).toBe(
      join(
        "/home/user",
        ".local",
        "share",
        "powershell",
        "PSReadLine",
        "ConsoleHost_history.txt",
      ),
    );
  });

  it("falls back for a blank XDG_DATA_HOME", () => {
    expect(
      resolvePowerShellHistoryPath(
        { XDG_DATA_HOME: "   " },
        "/home/user",
        "posix",
      ),
    ).toBe(
      join(
        "/home/user",
        ".local",
        "share",
        "powershell",
        "PSReadLine",
        "ConsoleHost_history.txt",
      ),
    );
  });

  it("uses the current platform when none is provided", () => {
    const env = {
      APPDATA: "C:/Users/user/AppData/Roaming",
      XDG_DATA_HOME: "/custom/data",
    };
    const expected =
      process.platform === "win32"
        ? join(
            "C:/Users/user/AppData/Roaming",
            "Microsoft",
            "Windows",
            "PowerShell",
            "PSReadLine",
            "ConsoleHost_history.txt",
          )
        : join(
            "/custom/data",
            "powershell",
            "PSReadLine",
            "ConsoleHost_history.txt",
          );

    expect(resolvePowerShellHistoryPath(env, "/home/user")).toBe(expected);
  });
});

describe("parsePowerShellHistoryBytes", () => {
  it("parses the ConsoleHost CRLF fixture with backtick continuations", () => {
    const bytes = readFileSync(
      join(fixtureDirectory, "powershell-consolehost-crlf.history"),
    );

    expect(parsePowerShellHistoryBytes(bytes)).toEqual({
      status: "available",
      entries: [
        { command: "Get-Process", ordinal: 1 },
        { command: "echo café", ordinal: 2 },
        {
          command: "Get-ChildItem -Path C:\\Users\n    -Recurse",
          ordinal: 3,
        },
        { command: "git status", ordinal: 4 },
      ],
      issues: [],
    });
  });

  it("parses plain lines as independent entries", () => {
    expect(
      parsePowerShellHistoryBytes(Buffer.from("Get-Process\r\necho one\r\n"))
        .entries,
    ).toEqual([
      { command: "Get-Process", ordinal: 1 },
      { command: "echo one", ordinal: 2 },
    ]);
  });

  it("joins multiple trailing-backtick continuation lines", () => {
    expect(
      parsePowerShellHistoryBytes(
        Buffer.from(
          "echo one`\r\n  echo two`\r\n    echo three\r\necho after\r\n",
        ),
      ).entries,
    ).toEqual([
      {
        command: "echo one\n  echo two\n    echo three",
        ordinal: 1,
      },
      { command: "echo after", ordinal: 2 },
    ]);
  });

  it("preserves backticks that are not continuation markers", () => {
    expect(
      parsePowerShellHistoryBytes(
        Buffer.from("echo `hello` world\r\necho done\r\n"),
      ).entries,
    ).toEqual([
      { command: "echo `hello` world", ordinal: 1 },
      { command: "echo done", ordinal: 2 },
    ]);
  });

  it("strips only the final backtick from a continued line", () => {
    expect(
      parsePowerShellHistoryBytes(Buffer.from("echo done``\r\nnext\r\n"))
        .entries,
    ).toEqual([{ command: "echo done`\nnext", ordinal: 1 }]);
  });

  it("omits a dangling continuation and reports it locally", () => {
    expect(
      parsePowerShellHistoryBytes(Buffer.from("echo before\r\necho one`\r\n")),
    ).toEqual({
      status: "available",
      entries: [{ command: "echo before", ordinal: 1 }],
      issues: [
        {
          kind: "malformed-entry",
          message: "Incomplete PowerShell history entry at line 2",
        },
      ],
    });
  });

  it("strips a UTF-8 BOM from the first entry", () => {
    const bytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("Get-Process\r\n"),
    ]);

    expect(parsePowerShellHistoryBytes(bytes).entries).toEqual([
      { command: "Get-Process", ordinal: 1 },
    ]);
  });

  it("accepts LF-only input and a missing final newline", () => {
    expect(
      parsePowerShellHistoryBytes(Buffer.from("Get-Process\necho one")).entries,
    ).toEqual([
      { command: "Get-Process", ordinal: 1 },
      { command: "echo one", ordinal: 2 },
    ]);
  });

  it("returns no entries for an empty history file", () => {
    expect(parsePowerShellHistoryBytes(Buffer.alloc(0))).toEqual({
      status: "available",
      entries: [],
      issues: [],
    });
  });
});

describe("PowerShellHistoryAdapter", () => {
  it("reads entries through the PowerShell adapter interface", async () => {
    const bytes = readFileSync(
      join(fixtureDirectory, "powershell-consolehost-crlf.history"),
    );
    const expectedPath = join(
      "C:/Users/user/AppData/Roaming",
      "Microsoft",
      "Windows",
      "PowerShell",
      "PSReadLine",
      "ConsoleHost_history.txt",
    );
    const adapter = new PowerShellHistoryAdapter({
      env: { APPDATA: "C:/Users/user/AppData/Roaming" },
      homeDirectory: "/home/user",
      platform: "windows",
      readFile: async (path) => {
        expect(path).toBe(expectedPath);
        return bytes;
      },
    });

    const result = await adapter.readEntries();

    expect(adapter.family).toBe("powershell");
    expect(result.status).toBe("available");
    expect(result.entries).toHaveLength(4);
  });

  it("reports an unreadable history source as unavailable", async () => {
    const adapter = new PowerShellHistoryAdapter({
      env: { XDG_DATA_HOME: "/missing/data" },
      homeDirectory: "/home/user",
      platform: "posix",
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
          message: `PowerShell history is unavailable at ${join(
            "/missing/data",
            "powershell",
            "PSReadLine",
            "ConsoleHost_history.txt",
          )}`,
        },
      ],
    });
  });
});
