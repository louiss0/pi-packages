import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  NushellHistoryAdapter,
  parseNushellHistoryOutput,
} from "./nushell-history";

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
}));

const fixtureDirectory = join(
  import.meta.dirname,
  "..",
  "..",
  "fixtures",
  "history",
);
const fixture = readFileSync(
  join(fixtureDirectory, "nushell-structured-output.json"),
  "utf8",
);
const mockedExecFile = vi.mocked(execFile);
const unavailable = {
  status: "unavailable",
  entries: [],
  issues: [
    {
      kind: "source-unavailable",
      message: "Nu history is unavailable",
    },
  ],
};

function mockExecFileResult(result: {
  error?: Error & { code?: string | number; killed?: boolean };
  stdout?: string;
  stderr?: string;
}) {
  mockedExecFile.mockImplementation(((
    _file: string,
    _args: readonly string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    callback(result.error ?? null, result.stdout ?? "", result.stderr ?? "");
  }) as unknown as typeof execFile);
}

describe("parseNushellHistoryOutput", () => {
  it("parses the structured Nushell output fixture", () => {
    expect(parseNushellHistoryOutput(fixture)).toEqual({
      status: "available",
      entries: [
        { command: "echo first", ordinal: 1 },
        { command: "echo café", ordinal: 2 },
        { command: "echo one\n  echo two", ordinal: 3 },
        { command: "git status", ordinal: 4 },
      ],
      issues: [],
    });
  });

  it("returns no entries for an empty history array", () => {
    expect(parseNushellHistoryOutput("[]\n")).toEqual({
      status: "available",
      entries: [],
      issues: [],
    });
  });

  it("reports malformed JSON as a non-fatal issue", () => {
    expect(parseNushellHistoryOutput("not json\n")).toEqual({
      status: "available",
      entries: [],
      issues: [
        {
          kind: "malformed-entry",
          message: "Malformed Nu history output",
        },
      ],
    });
  });

  it("reports empty output as malformed", () => {
    expect(parseNushellHistoryOutput("")).toEqual({
      status: "available",
      entries: [],
      issues: [
        {
          kind: "malformed-entry",
          message: "Malformed Nu history output",
        },
      ],
    });
  });

  it("reports non-array JSON as a non-fatal issue", () => {
    expect(parseNushellHistoryOutput('{"command":"echo first"}\n')).toEqual({
      status: "available",
      entries: [],
      issues: [
        {
          kind: "malformed-entry",
          message: "Malformed Nu history output",
        },
      ],
    });
  });

  it("keeps valid strings and reports non-string array items locally", () => {
    expect(
      parseNushellHistoryOutput(
        JSON.stringify(["echo first", 42, null, "git status"]),
      ),
    ).toEqual({
      status: "available",
      entries: [
        { command: "echo first", ordinal: 1 },
        { command: "git status", ordinal: 2 },
      ],
      issues: [
        {
          kind: "malformed-entry",
          message: "Malformed Nu history entry at index 1",
        },
        {
          kind: "malformed-entry",
          message: "Malformed Nu history entry at index 2",
        },
      ],
    });
  });

  it("tolerates startup output before the JSON array", () => {
    expect(parseNushellHistoryOutput(`welcome to nu\n${fixture}`)).toEqual({
      status: "available",
      entries: [
        { command: "echo first", ordinal: 1 },
        { command: "echo café", ordinal: 2 },
        { command: "echo one\n  echo two", ordinal: 3 },
        { command: "git status", ordinal: 4 },
      ],
      issues: [],
    });
  });
});

describe("NushellHistoryAdapter", () => {
  it("asks Nu for structured history entries", async () => {
    const exec = vi.fn(async (command: string, args: string[]) => {
      expect(command).toBe("nu");
      expect(args).toEqual(["-c", "history | get command | to json --raw"]);
      return {
        stdout: fixture,
        stderr: "",
        code: 0,
        killed: false,
        truncated: false,
      };
    });
    const adapter = new NushellHistoryAdapter({ exec });

    const result = await adapter.readEntries();

    expect(adapter.family).toBe("nushell");
    expect(result.status).toBe("available");
    expect(result.entries).toHaveLength(4);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("reports a nonzero Nu exit as unavailable", async () => {
    const adapter = new NushellHistoryAdapter({
      exec: async () => ({
        stdout: "",
        stderr: "history unavailable",
        code: 1,
        killed: false,
        truncated: false,
      }),
    });

    expect(await adapter.readEntries()).toEqual({
      status: "unavailable",
      entries: [],
      issues: [
        {
          kind: "source-unavailable",
          message: "Nu history is unavailable",
        },
      ],
    });
  });

  it("reports a rejected Nu execution as unavailable", async () => {
    const adapter = new NushellHistoryAdapter({
      exec: async () => {
        throw new Error("nu not found");
      },
    });

    expect(await adapter.readEntries()).toEqual({
      status: "unavailable",
      entries: [],
      issues: [
        {
          kind: "source-unavailable",
          message: "Nu history is unavailable",
        },
      ],
    });
  });

  it("reports truncated Nu output as unavailable", async () => {
    const adapter = new NushellHistoryAdapter({
      exec: async () => ({
        stdout: fixture,
        stderr: "",
        code: 0,
        killed: false,
        truncated: true,
      }),
    });

    expect(await adapter.readEntries()).toEqual({
      status: "unavailable",
      entries: [],
      issues: [
        {
          kind: "source-unavailable",
          message: "Nu history is unavailable",
        },
      ],
    });
  });

  it("reports a killed Nu process as unavailable", async () => {
    const adapter = new NushellHistoryAdapter({
      exec: async () => ({
        stdout: fixture,
        stderr: "",
        code: 0,
        killed: true,
        truncated: false,
      }),
    });

    expect(await adapter.readEntries()).toEqual(unavailable);
  });
});

describe("NushellHistoryAdapter default execution", () => {
  beforeEach(() => {
    mockedExecFile.mockReset();
  });

  it("executes nu with the structured history script", async () => {
    mockExecFileResult({ stdout: fixture });
    const adapter = new NushellHistoryAdapter();

    const result = await adapter.readEntries();

    expect(mockedExecFile).toHaveBeenCalledWith(
      "nu",
      ["-c", "history | get command | to json --raw"],
      expect.objectContaining({ encoding: "utf8", windowsHide: true }),
      expect.any(Function),
    );
    expect(result.status).toBe("available");
    expect(result.entries).toHaveLength(4);
  });

  it("reports a child-process error with a string code as unavailable", async () => {
    mockExecFileResult({
      error: Object.assign(new Error("missing"), { code: "ENOENT" }),
    });

    expect(await new NushellHistoryAdapter().readEntries()).toEqual(
      unavailable,
    );
  });

  it("reports a child-process error with a numeric code as unavailable", async () => {
    mockExecFileResult({
      error: Object.assign(new Error("failed"), { code: 2 }),
    });

    expect(await new NushellHistoryAdapter().readEntries()).toEqual(
      unavailable,
    );
  });

  it("reports a killed child process as unavailable", async () => {
    mockExecFileResult({
      error: Object.assign(new Error("timeout"), { killed: true }),
    });

    expect(await new NushellHistoryAdapter().readEntries()).toEqual(
      unavailable,
    );
  });
});
