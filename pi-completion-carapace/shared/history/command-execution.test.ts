import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createOutputSpillPath,
  executeHistoryCommand,
  executeShellPlan,
  formatCanonicalOutput,
  formatExecutionNotification,
  OUTPUT_PREVIEW_MAX_BYTES,
  OUTPUT_PREVIEW_MAX_LINES,
  parsePositiveSetting,
  resolveOutputLimitSettings,
  type TailTruncationResult,
  type TailTruncator,
} from "./command-execution";
import type { ShellExecutionPlan } from "./shell-profile";

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
}));

const mockedExecFile = vi.mocked(execFile);
const tempDirectories: string[] = [];

async function makeTempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-command-execution-"));
  tempDirectories.push(directory);
  return directory;
}

function argvPlan(
  executable = "nu",
  commandFlag: "-c" | "-Command" = "-c",
): ShellExecutionPlan {
  return { kind: "argv", executable, commandFlag };
}

function tailResult(
  content: string,
  overrides: Partial<TailTruncationResult> = {},
): TailTruncationResult {
  const lines = content.length === 0 ? 0 : content.split("\n").length;
  const bytes = Buffer.byteLength(content, "utf8");
  return {
    content,
    truncated: false,
    totalLines: lines,
    totalBytes: bytes,
    outputLines: lines,
    outputBytes: bytes,
    ...overrides,
  };
}

function passThroughTruncator(): TailTruncator & ReturnType<typeof vi.fn> {
  return vi.fn((content: string) => tailResult(content));
}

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

afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of tempDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("formatCanonicalOutput", () => {
  it("joins non-empty stdout and stderr in order with outer trimming", () => {
    expect(formatCanonicalOutput("  out  ", "  err  ")).toBe("out  \n  err");
    expect(formatCanonicalOutput("out", "err")).toBe("out\nerr");
  });

  it("omits empty streams and trims whitespace-only output", () => {
    expect(formatCanonicalOutput("", "err")).toBe("err");
    expect(formatCanonicalOutput("out", "")).toBe("out");
    expect(formatCanonicalOutput("   ", "err")).toBe("err");
    expect(formatCanonicalOutput("", "   ")).toBe("");
  });
});

describe("parsePositiveSetting", () => {
  it("parses positive integers", () => {
    expect(parsePositiveSetting("2000", 10)).toBe(2000);
    expect(parsePositiveSetting(" 42 ", 10)).toBe(42);
    expect(parsePositiveSetting("0010", 10)).toBe(10);
  });

  it.each(["", "abc", "0", "-5", "12.5", "12abc", "Infinity"])(
    "falls back for invalid value %j",
    (value) => {
      expect(parsePositiveSetting(value, 10)).toBe(10);
    },
  );

  it("falls back for undefined", () => {
    expect(parsePositiveSetting(undefined, 10)).toBe(10);
  });
});

describe("resolveOutputLimitSettings", () => {
  it("parses raw shell-neutral output settings against supplied defaults", () => {
    expect(
      resolveOutputLimitSettings(
        { maxOutputLines: "123" },
        { maxOutputLines: 2000, maxOutputBytes: 51200 },
      ),
    ).toEqual({
      maxOutputLines: 123,
      maxOutputBytes: 51200,
    });
  });

  it("falls back to defaults for invalid stored values", () => {
    expect(
      resolveOutputLimitSettings(
        { maxOutputLines: "not-a-number", maxOutputBytes: "0" },
        { maxOutputLines: 2000, maxOutputBytes: 51200 },
      ),
    ).toEqual({
      maxOutputLines: 2000,
      maxOutputBytes: 51200,
    });
  });
});

describe("createOutputSpillPath", () => {
  it("creates a timestamped unique text path in the temp directory", () => {
    const path = createOutputSpillPath("/tmp", 1700000000000, "abc123");

    expect(path).toBe(
      join("/tmp", "pi-completion-carapace-output_1700000000000_abc123.txt"),
    );
  });
});

describe("executeShellPlan", () => {
  it("runs argv plans with the matched executable, command flag, and cwd", async () => {
    const exec = vi.fn(async () => ({
      stdout: "out",
      stderr: "err",
      code: 3,
      killed: false,
      truncated: false,
    }));

    const result = await executeShellPlan(
      "echo one",
      "/project",
      argvPlan("C:/PowerShell/pwsh.exe", "-Command"),
      { exec },
    );

    expect(exec).toHaveBeenCalledWith(
      "C:/PowerShell/pwsh.exe",
      ["-Command", "echo one"],
      { cwd: "/project" },
    );
    expect(result).toEqual({
      stdout: "out",
      stderr: "err",
      code: 3,
      killed: false,
      truncated: false,
    });
  });

  it("runs Bash plans through BashOperations and collects streamed data", async () => {
    const onData = vi.fn();
    const operations = {
      exec: vi.fn(async (_command, _cwd, options) => {
        options.onData(Buffer.from("out"));
        options.onData(Buffer.from("put"));
        return { exitCode: 0 };
      }),
    };

    const result = await executeShellPlan("echo one", "/project", {
      kind: "bash-operations",
      operations,
    });

    expect(operations.exec).toHaveBeenCalledWith(
      "echo one",
      "/project",
      expect.objectContaining({ onData: expect.any(Function) }),
    );
    expect(result).toEqual({
      stdout: "output",
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    });
  });

  it("treats a null Bash exit code as failure", async () => {
    const result = await executeShellPlan("echo one", "/project", {
      kind: "bash-operations",
      operations: {
        exec: async () => ({ exitCode: null }),
      },
    });

    expect(result.code).toBe(1);
  });

  it("converts Bash execution errors into failed results", async () => {
    const result = await executeShellPlan("echo one", "/project", {
      kind: "bash-operations",
      operations: {
        exec: async (_command, _cwd, options) => {
          options.onData(Buffer.from("partial"));
          throw new Error("shell failed");
        },
      },
    });

    expect(result).toEqual({
      stdout: "partial",
      stderr: "shell failed",
      code: 1,
      killed: false,
      truncated: false,
    });
  });

  it("converts argv execution errors into failed results", async () => {
    const result = await executeShellPlan("echo one", "/project", argvPlan(), {
      exec: async () => {
        throw new Error("spawn failed");
      },
    });

    expect(result).toEqual({
      stdout: "",
      stderr: "spawn failed",
      code: 1,
      killed: false,
      truncated: false,
    });
  });
});

describe("executeShellPlan default argv execution", () => {
  beforeEach(() => {
    mockedExecFile.mockReset();
  });

  it("runs argv commands with execFile when no executor is injected", async () => {
    mockExecFileResult({ stdout: "ok", stderr: "" });

    const result = await executeShellPlan(
      "echo one",
      "/project",
      argvPlan("zsh", "-c"),
    );

    expect(mockedExecFile).toHaveBeenCalledWith(
      "zsh",
      ["-c", "echo one"],
      expect.objectContaining({
        cwd: "/project",
        encoding: "utf8",
        windowsHide: true,
      }),
      expect.any(Function),
    );
    expect(result).toEqual({
      stdout: "ok",
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    });
  });

  it("reports execFile errors with numeric and string codes", async () => {
    mockExecFileResult({
      error: Object.assign(new Error("failed"), { code: 2 }),
      stderr: "bad",
    });
    expect(
      (await executeShellPlan("echo one", "/project", argvPlan("zsh", "-c")))
        .code,
    ).toBe(2);

    mockExecFileResult({
      error: Object.assign(new Error("missing"), { code: "ENOENT" }),
    });
    expect(
      await executeShellPlan("echo one", "/project", argvPlan("zsh", "-c")),
    ).toMatchObject({
      stdout: "",
      stderr: "missing",
      code: 1,
      killed: false,
      truncated: false,
    });
  });
});

describe("formatExecutionNotification", () => {
  it("formats untruncated output with command, exit code, and output", () => {
    expect(
      formatExecutionNotification({
        command: "echo one",
        code: 0,
        output: "one",
        truncated: false,
        totalLines: 1,
        totalBytes: 3,
      }),
    ).toEqual({
      type: "info",
      message: "Executed: echo one\nExit code: 0\none",
    });
  });

  it("uses the compact exit form when there is no output", () => {
    expect(
      formatExecutionNotification({
        command: "true",
        code: 0,
        output: "",
        truncated: false,
        totalLines: 0,
        totalBytes: 0,
      }),
    ).toEqual({
      type: "info",
      message: "Executed: true\n(command exited with code 0)",
    });

    expect(
      formatExecutionNotification({
        command: "false",
        code: 1,
        output: "",
        truncated: false,
        totalLines: 0,
        totalBytes: 0,
      }),
    ).toEqual({
      type: "error",
      message: "Executed: false\n(command exited with code 1)",
    });
  });

  it("formats spilled output with path, counts, and preview", () => {
    const result = formatExecutionNotification({
      command: "echo many",
      code: 2,
      output: "many lines",
      truncated: true,
      outputPath: "/tmp/output.txt",
      totalLines: 50,
      totalBytes: 500,
      preview: "tail preview",
      previewLines: 40,
      previewBytes: 11,
    });

    expect(result).toEqual({
      type: "error",
      message: [
        "Executed: echo many",
        "Exit code: 2",
        "Full output saved to: /tmp/output.txt",
        "Output lines: 50",
        "Output bytes: 500",
        "Tail preview (40 lines, 11 bytes):",
        "tail preview",
      ].join("\n"),
    });
  });

  it("formats spill write failures without losing the preview", () => {
    const result = formatExecutionNotification({
      command: "echo many",
      code: 0,
      output: "many lines",
      truncated: true,
      spillError: "disk full",
      totalLines: 50,
      totalBytes: 500,
      preview: "tail preview",
      previewLines: 40,
      previewBytes: 11,
    });

    expect(result.type).toBe("info");
    expect(result.message).toContain(
      "Full output could not be saved: disk full",
    );
    expect(result.message).toContain("tail preview");
    expect(result.message).not.toContain("Full output saved to:");
  });
});

describe("executeHistoryCommand", () => {
  it("executes through the matched plan and returns an inline notification", async () => {
    const exec = vi.fn(async () => ({
      stdout: "hello",
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    }));
    const truncateTail = passThroughTruncator();

    const result = await executeHistoryCommand(
      {
        command: "echo hello",
        cwd: "/project",
        execution: argvPlan(),
        limits: { maxOutputLines: 100, maxOutputBytes: 1000 },
      },
      { exec, truncateTail },
    );

    expect(exec).toHaveBeenCalledWith("nu", ["-c", "echo hello"], {
      cwd: "/project",
    });
    expect(truncateTail).toHaveBeenCalledWith("hello", {
      maxLines: 100,
      maxBytes: 1000,
    });
    expect(result).toMatchObject({
      command: "echo hello",
      code: 0,
      output: "hello",
      truncated: false,
      notification: {
        type: "info",
        message: "Executed: echo hello\nExit code: 0\nhello",
      },
    });
  });

  it("canonicalizes stdout then stderr for nonzero commands", async () => {
    const result = await executeHistoryCommand(
      {
        command: "bad command",
        cwd: "/project",
        execution: argvPlan(),
        limits: { maxOutputLines: 100, maxOutputBytes: 1000 },
      },
      {
        exec: async () => ({
          stdout: "out",
          stderr: "err",
          code: 2,
          killed: false,
          truncated: false,
        }),
        truncateTail: passThroughTruncator(),
      },
    );

    expect(result.output).toBe("out\nerr");
    expect(result.notification).toEqual({
      type: "error",
      message: "Executed: bad command\nExit code: 2\nout\nerr",
    });
  });

  it("uses compact notification text when command output is empty", async () => {
    const result = await executeHistoryCommand(
      {
        command: "true",
        cwd: "/project",
        execution: argvPlan(),
        limits: { maxOutputLines: 100, maxOutputBytes: 1000 },
      },
      {
        exec: async () => ({
          stdout: "",
          stderr: "",
          code: 0,
          killed: false,
          truncated: false,
        }),
        truncateTail: passThroughTruncator(),
      },
    );

    expect(result.notification).toEqual({
      type: "info",
      message: "Executed: true\n(command exited with code 0)",
    });
  });

  it("spills oversized output to a timestamped temp file with a short tail preview", async () => {
    const tempDirectory = await makeTempDirectory();
    const output = Array.from(
      { length: 50 },
      (_, index) => `line-${index + 1}`,
    ).join("\n");
    const preview = Array.from(
      { length: 40 },
      (_, index) => `line-${index + 11}`,
    ).join("\n");
    const truncateTail = vi.fn(
      (content: string, options: { maxLines: number; maxBytes: number }) =>
        options.maxLines === OUTPUT_PREVIEW_MAX_LINES
          ? tailResult(preview, {
              truncated: true,
              totalLines: 50,
              totalBytes: Buffer.byteLength(output, "utf8"),
              outputLines: 40,
              outputBytes: Buffer.byteLength(preview, "utf8"),
            })
          : tailResult(content, {
              truncated: true,
              totalLines: 50,
              totalBytes: Buffer.byteLength(output, "utf8"),
              outputLines: 5,
              outputBytes: Buffer.byteLength(output, "utf8"),
            }),
    );

    const result = await executeHistoryCommand(
      {
        command: "echo many",
        cwd: "/project",
        execution: argvPlan(),
        limits: { maxOutputLines: 5, maxOutputBytes: 100000 },
      },
      {
        tempDirectory,
        now: () => 1700000000000,
        createUniqueId: () => "fixed-id",
        truncateTail,
        exec: async () => ({
          stdout: output,
          stderr: "",
          code: 0,
          killed: false,
          truncated: false,
        }),
      },
    );

    const expectedPath = createOutputSpillPath(
      tempDirectory,
      1700000000000,
      "fixed-id",
    );
    expect(result.truncated).toBe(true);
    expect(result.outputPath).toBe(expectedPath);
    expect(result.output).toBe(output);
    await expect(readFile(expectedPath, "utf8")).resolves.toBe(output);
    expect(truncateTail).toHaveBeenNthCalledWith(1, output, {
      maxLines: 5,
      maxBytes: 100000,
    });
    expect(truncateTail).toHaveBeenNthCalledWith(2, output, {
      maxLines: OUTPUT_PREVIEW_MAX_LINES,
      maxBytes: OUTPUT_PREVIEW_MAX_BYTES,
    });

    expect(result.notification.type).toBe("info");
    expect(result.notification.message).toContain("Executed: echo many");
    expect(result.notification.message).toContain("Exit code: 0");
    expect(result.notification.message).toContain(
      `Full output saved to: ${expectedPath}`,
    );
    expect(result.notification.message).toContain("Output lines: 50");
    expect(result.notification.message).toContain(
      `Output bytes: ${Buffer.byteLength(output, "utf8")}`,
    );
    expect(result.notification.message).toContain("Tail preview (40 lines");
    expect(result.notification.message).toContain(preview);
    expect(result.notification.message).not.toContain("line-1\n");
  });

  it("spills when the byte limit is exceeded first", async () => {
    const tempDirectory = await makeTempDirectory();
    const output = "x".repeat(100);
    const truncateTail = vi.fn(() =>
      tailResult(output, {
        truncated: true,
        totalLines: 1,
        totalBytes: 100,
        outputLines: 1,
        outputBytes: 100,
      }),
    );

    const result = await executeHistoryCommand(
      {
        command: "long line",
        cwd: "/project",
        execution: argvPlan(),
        limits: { maxOutputLines: 100, maxOutputBytes: 50 },
      },
      {
        tempDirectory,
        now: () => 123,
        createUniqueId: () => "bytes",
        truncateTail,
        exec: async () => ({
          stdout: output,
          stderr: "",
          code: 0,
          killed: false,
          truncated: false,
        }),
      },
    );

    expect(result.truncated).toBe(true);
    expect(result.outputPath).toBe(
      createOutputSpillPath(tempDirectory, 123, "bytes"),
    );
    expect(result.notification.message).toContain("Output bytes: 100");
  });

  it("spills to the OS temp directory rather than the project cwd by default", async () => {
    const result = await executeHistoryCommand(
      {
        command: "echo two",
        cwd: "/project",
        execution: argvPlan(),
        limits: { maxOutputLines: 1, maxOutputBytes: 1000 },
      },
      {
        truncateTail: vi.fn((content: string) =>
          tailResult(content, {
            truncated: true,
            totalLines: 2,
            totalBytes: Buffer.byteLength(content, "utf8"),
            outputLines: 1,
            outputBytes: Buffer.byteLength("two", "utf8"),
          }),
        ),
        exec: async () => ({
          stdout: "one\ntwo",
          stderr: "",
          code: 0,
          killed: false,
          truncated: false,
        }),
      },
    );

    expect(result.outputPath).toBeDefined();
    expect(dirname(result.outputPath!)).toBe(tmpdir());
    await expect(readFile(result.outputPath!, "utf8")).resolves.toBe(
      "one\ntwo",
    );
    await rm(result.outputPath!, { force: true });
  });

  it("handles spill write failures without dropping the preview", async () => {
    const tempDirectory = await makeTempDirectory();

    const result = await executeHistoryCommand(
      {
        command: "echo many",
        cwd: "/project",
        execution: argvPlan(),
        limits: { maxOutputLines: 1, maxOutputBytes: 1000 },
      },
      {
        tempDirectory,
        now: () => 5,
        createUniqueId: () => "fail",
        truncateTail: vi.fn((content: string) =>
          tailResult(content, {
            truncated: true,
            totalLines: 2,
            totalBytes: Buffer.byteLength(content, "utf8"),
            outputLines: 1,
            outputBytes: Buffer.byteLength("two", "utf8"),
          }),
        ),
        writeSpillFile: async () => {
          throw new Error("disk full");
        },
        exec: async () => ({
          stdout: "one\ntwo",
          stderr: "",
          code: 0,
          killed: false,
          truncated: false,
        }),
      },
    );

    expect(result.truncated).toBe(true);
    expect(result.outputPath).toBeUndefined();
    expect(result.spillError).toBe("disk full");
    expect(result.notification.message).toContain(
      "Full output could not be saved: disk full",
    );
    expect(result.notification.message).toContain("one\ntwo");
  });

  it("keeps overlapping executions independent and spills to distinct files", async () => {
    const tempDirectory = await makeTempDirectory();
    const delays = [20, 0];

    const results = await Promise.all(
      ["first", "second"].map((name, index) =>
        executeHistoryCommand(
          {
            command: `echo ${name}`,
            cwd: "/project",
            execution: argvPlan(),
            limits: { maxOutputLines: 1, maxOutputBytes: 1000 },
          },
          {
            tempDirectory,
            now: () => 42,
            truncateTail: vi.fn((content: string) =>
              tailResult(content, {
                truncated: true,
                totalLines: 2,
                totalBytes: Buffer.byteLength(content, "utf8"),
                outputLines: 1,
                outputBytes: Buffer.byteLength(content, "utf8"),
              }),
            ),
            exec: async () => {
              await new Promise((resolve) =>
                setTimeout(resolve, delays[index]),
              );
              return {
                stdout: `${name}-one\n${name}-two`,
                stderr: "",
                code: 0,
                killed: false,
                truncated: false,
              };
            },
          },
        ),
      ),
    );

    expect(results[0]?.outputPath).toBeDefined();
    expect(results[1]?.outputPath).toBeDefined();
    expect(results[0]?.outputPath).not.toBe(results[1]?.outputPath);
    await expect(readFile(results[0]!.outputPath!, "utf8")).resolves.toBe(
      "first-one\nfirst-two",
    );
    await expect(readFile(results[1]!.outputPath!, "utf8")).resolves.toBe(
      "second-one\nsecond-two",
    );
  });
});
