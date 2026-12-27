import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  collectLinuxProcfsRows,
  collectProcessesForPlatform,
  collectPsProcesses,
  collectWindowsProcesses,
  createLaunchShellDetector,
  createPlatformLaunchShellDetector,
  parsePsSnapshot,
  parseWindowsCimProcesses,
} from "./launch-shell-detection";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("parsePsSnapshot", () => {
  it("parses pid, ppid, comm, and args while preserving command text", () => {
    const rows = parsePsSnapshot(`
  100    90 bash bash -c pi --with spaces
   90     1 zsh zsh
`);

    expect(rows).toEqual([
      {
        pid: 100,
        ppid: 90,
        name: "bash",
        commandLine: "bash -c pi --with spaces",
      },
      {
        pid: 90,
        ppid: 1,
        name: "zsh",
        commandLine: "zsh",
      },
    ]);
  });

  it("ignores malformed rows", () => {
    expect(parsePsSnapshot("not-a-process\n100 90 bash bash\n")).toHaveLength(
      1,
    );
  });
});

describe("parseWindowsCimProcesses", () => {
  it("normalizes CIM process rows and ISO creation dates", () => {
    const rows = parseWindowsCimProcesses([
      {
        ProcessId: 100,
        ParentProcessId: 90,
        Name: "pwsh.exe",
        ExecutablePath: "C:/Program Files/PowerShell/7/pwsh.exe",
        CommandLine: "pwsh.exe",
        CreationDate: "2026-12-27T10:00:00.000Z",
      },
    ]);

    expect(rows).toEqual([
      {
        pid: 100,
        ppid: 90,
        name: "pwsh.exe",
        executablePath: "C:/Program Files/PowerShell/7/pwsh.exe",
        commandLine: "pwsh.exe",
        createdAt: Date.parse("2026-12-27T10:00:00.000Z"),
      },
    ]);
  });

  it("supports PowerShell JSON date envelopes", () => {
    const rows = parseWindowsCimProcesses([
      {
        ProcessId: 100,
        ParentProcessId: 1,
        CreationDate: "/Date(1766848800000)/",
      },
    ]);

    expect(rows[0]?.createdAt).toBe(1766848800000);
  });

  it("supports WMI datetime strings and null command fields", () => {
    const rows = parseWindowsCimProcesses([
      {
        ProcessId: 100,
        ParentProcessId: 1,
        Name: "powershell.exe",
        ExecutablePath: null,
        CommandLine: null,
        CreationDate: "20261227100000.000000+000",
      },
    ]);

    expect(rows[0]).toMatchObject({
      pid: 100,
      ppid: 1,
      name: "powershell.exe",
    });
    expect(rows[0]).not.toHaveProperty("executablePath");
    expect(rows[0]).not.toHaveProperty("commandLine");
    expect(rows[0]?.createdAt).toBe(Date.UTC(2026, 11, 27, 10, 0, 0));
  });
});

describe("collectLinuxProcfsRows", () => {
  it("walks procfs ancestors using status, exe, and cmdline data", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-completion-procfs-"));
    temporaryDirectories.push(root);
    await mkdir(join(root, "100"));
    await mkdir(join(root, "90"));
    await writeFile(join(root, "100", "status"), "Name:\tsh\nPPid:\t90\n");
    await writeFile(join(root, "90", "status"), "Name:\tzsh\nPPid:\t1\n");
    await writeFile(join(root, "100", "cmdline"), Buffer.from("sh\0-c\0pi\0"));
    await writeFile(join(root, "90", "cmdline"), Buffer.from("-zsh\0"));
    await symlink("zsh-executable", join(root, "90", "exe"));

    const result = await collectLinuxProcfsRows({
      startPid: 100,
      procRoot: root,
    });

    expect(result).toMatchObject({
      status: "ok",
      rows: [
        {
          pid: 100,
          ppid: 90,
          name: "sh",
          argv: ["sh", "-c", "pi"],
        },
        {
          pid: 90,
          ppid: 1,
          name: "zsh",
          executablePath: "zsh-executable",
          argv: ["-zsh"],
        },
      ],
    });
  });

  it("fails closed when an ancestor is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-completion-procfs-"));
    temporaryDirectories.push(root);

    const result = await collectLinuxProcfsRows({
      startPid: 100,
      procRoot: root,
    });

    expect(result.status).toBe("error");
  });
});

describe("createLaunchShellDetector", () => {
  it("collects once and permanently caches classification", async () => {
    const collectProcesses = vi.fn(async () => ({
      status: "ok" as const,
      rows: [
        {
          pid: 100,
          ppid: 1,
          name: "bash",
          argv: ["bash"],
        },
      ],
    }));
    const detect = createLaunchShellDetector({
      collectProcesses,
      startPid: 100,
      env: {},
      platform: "posix",
    });

    const first = await detect();
    const second = await detect();

    expect(first).toMatchObject({ status: "confident", family: "bash" });
    expect(second).toEqual(first);
    expect(collectProcesses).toHaveBeenCalledTimes(1);
  });

  it("turns collection failure into an inconclusive result", async () => {
    const detect = createLaunchShellDetector({
      collectProcesses: async () => ({
        status: "error" as const,
        reason: "timeout",
      }),
      startPid: 100,
      env: {},
      platform: "posix",
    });

    await expect(detect()).resolves.toMatchObject({
      status: "inconclusive",
      reason: "collector-error",
    });
  });
});

describe("platform process collectors", () => {
  it("collects a Windows PowerShell/CIM snapshot with hidden noninteractive startup", async () => {
    const runCommand = vi.fn(async () => ({
      status: "ok" as const,
      stdout: JSON.stringify([
        {
          ProcessId: 100,
          ParentProcessId: 1,
          Name: "pwsh.exe",
          ExecutablePath: "C:/Program Files/PowerShell/7/pwsh.exe",
          CommandLine: "pwsh.exe",
          CreationDate: "2026-12-27T10:00:00.000Z",
        },
      ]),
    }));

    const result = await collectWindowsProcesses({ runCommand });

    expect(runCommand).toHaveBeenCalledWith(
      "powershell.exe",
      expect.arrayContaining(["-NoProfile", "-NonInteractive", "-Command"]),
      expect.objectContaining({ timeoutMs: 2_000, windowsHide: true }),
    );
    expect(result).toMatchObject({
      status: "ok",
      rows: [{ pid: 100, ppid: 1, name: "pwsh.exe" }],
    });
  });

  it("fails inconclusively for Windows collector errors or malformed JSON", async () => {
    await expect(
      collectWindowsProcesses({
        runCommand: async () => ({
          status: "error" as const,
          reason: "timeout",
        }),
      }),
    ).resolves.toEqual({ status: "error", reason: "timeout" });
    await expect(
      collectWindowsProcesses({
        runCommand: async () => ({ status: "ok" as const, stdout: "not-json" }),
      }),
    ).resolves.toEqual({ status: "error", reason: "invalid-json" });
  });

  it("collects one ps snapshot for POSIX platforms", async () => {
    const runCommand = vi.fn(async () => ({
      status: "ok" as const,
      stdout: "100 90 bash bash -c pi\n90 1 zsh zsh\n",
    }));

    const result = await collectPsProcesses({ runCommand });

    expect(runCommand).toHaveBeenCalledWith(
      "ps",
      ["-A", "-w", "-o", "pid=", "-o", "ppid=", "-o", "comm=", "-o", "args="],
      expect.objectContaining({ timeoutMs: 2_000 }),
    );
    expect(result).toMatchObject({
      status: "ok",
      rows: [
        { pid: 100, ppid: 90, name: "bash" },
        { pid: 90, ppid: 1, name: "zsh" },
      ],
    });
  });

  it("uses procfs first on Linux and only falls back to ps when procfs is unusable", async () => {
    const runCommand = vi.fn(async () => ({
      status: "ok" as const,
      stdout: "100 1 bash bash\n",
    }));

    const fallback = await collectProcessesForPlatform({
      platform: "linux",
      startPid: 100,
      procRoot: "/definitely/missing/proc",
      runCommand,
    });
    expect(fallback).toMatchObject({ status: "ok", rows: [{ name: "bash" }] });
    expect(runCommand).toHaveBeenCalledTimes(1);

    runCommand.mockClear();
    const root = await mkdtemp(
      join(tmpdir(), "pi-completion-procfs-platform-"),
    );
    temporaryDirectories.push(root);
    await mkdir(join(root, "100"));
    await writeFile(join(root, "100", "status"), "Name:\tbash\nPPid:\t1\n");
    const proc = await collectProcessesForPlatform({
      platform: "linux",
      startPid: 100,
      procRoot: root,
      runCommand,
    });
    expect(proc.status).toBe("ok");
    expect(runCommand).not.toHaveBeenCalled();
  });
});

describe("createPlatformLaunchShellDetector", () => {
  it("wires platform collection into the strict classifier seam", async () => {
    const detect = createPlatformLaunchShellDetector({
      platform: "win32",
      startPid: 100,
      env: {},
      collectProcesses: async () => ({
        status: "ok",
        rows: [
          {
            pid: 100,
            ppid: 1,
            name: "PwSh.EXE",
            commandLine: "pwsh.exe",
          },
        ],
      }),
    });

    await expect(detect()).resolves.toMatchObject({
      status: "confident",
      family: "powershell",
    });
  });
});

describe("process collection edge coverage", () => {
  it("returns no Windows rows for non-array input or malformed entries", () => {
    expect(parseWindowsCimProcesses({ not: "an-array" })).toEqual([]);
    expect(
      parseWindowsCimProcesses([
        null,
        "not-an-object",
        { ProcessId: "100", ParentProcessId: 1 },
        { ProcessId: 100, ParentProcessId: 1, CreationDate: "not-a-date" },
      ]),
    ).toEqual([{ pid: 100, ppid: 1 }]);
  });

  it("returns malformed-process-rows for empty collector snapshots", async () => {
    await expect(
      collectWindowsProcesses({
        runCommand: async () => ({ status: "ok", stdout: "[]" }),
      }),
    ).resolves.toEqual({ status: "error", reason: "malformed-process-rows" });
    await expect(
      collectPsProcesses({
        runCommand: async () => ({ status: "ok", stdout: "malformed\n" }),
      }),
    ).resolves.toEqual({ status: "error", reason: "malformed-process-rows" });
  });

  it("propagates ps collector command failure", async () => {
    await expect(
      collectPsProcesses({
        runCommand: async () => ({ status: "error", reason: "command-failed" }),
      }),
    ).resolves.toEqual({ status: "error", reason: "command-failed" });
  });

  it("delegates win32 and darwin platform collection", async () => {
    const windowsRunCommand = vi.fn(async () => ({
      status: "ok" as const,
      stdout: JSON.stringify([
        { ProcessId: 100, ParentProcessId: 1, Name: "pwsh.exe" },
      ]),
    }));
    await expect(
      collectProcessesForPlatform({
        platform: "win32",
        runCommand: windowsRunCommand,
      }),
    ).resolves.toMatchObject({ status: "ok" });
    expect(windowsRunCommand).toHaveBeenCalledWith(
      "powershell.exe",
      expect.any(Array),
      expect.any(Object),
    );

    const posixRunCommand = vi.fn(async () => ({
      status: "ok" as const,
      stdout: "100 1 zsh zsh\n",
    }));
    await expect(
      collectProcessesForPlatform({
        platform: "darwin",
        runCommand: posixRunCommand,
      }),
    ).resolves.toMatchObject({ status: "ok", rows: [{ name: "zsh" }] });
  });

  it("fails closed on unsupported platforms", async () => {
    await expect(
      collectProcessesForPlatform({ platform: "freebsd" }),
    ).resolves.toEqual({
      status: "error",
      reason: "unsupported-platform:freebsd",
    });
  });

  it("reports procfs rows whose status lacks PPid", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "pi-completion-procfs-bad-status-"),
    );
    temporaryDirectories.push(root);
    await mkdir(join(root, "100"));
    await writeFile(join(root, "100", "status"), "Name:\tbash\n");

    await expect(
      collectLinuxProcfsRows({ startPid: 100, procRoot: root }),
    ).resolves.toEqual({
      status: "error",
      reason: "procfs-status-missing-ppid",
    });
  });

  it("treats missing and empty procfs command lines as neutral", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "pi-completion-procfs-empty-cmdline-"),
    );
    temporaryDirectories.push(root);
    await mkdir(join(root, "100"));
    await writeFile(join(root, "100", "status"), "Name:\tbash\nPPid:\t1\n");
    await writeFile(join(root, "100", "cmdline"), Buffer.alloc(0));

    const result = await collectLinuxProcfsRows({
      startPid: 100,
      procRoot: root,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.rows[0]).not.toHaveProperty("argv");
    }
  });

  it("uses process defaults for the platform detector when overrides are omitted", async () => {
    const detect = createPlatformLaunchShellDetector({
      collectProcesses: async () => ({
        status: "ok",
        rows: [
          {
            pid: process.ppid,
            ppid: 1,
            name: process.platform === "win32" ? "pwsh.exe" : "bash",
          },
        ],
      }),
    });

    await expect(detect()).resolves.toMatchObject({ status: "confident" });
  });
});

describe("launch-shell detector exception handling", () => {
  it("turns a rejected collection into an inconclusive result", async () => {
    const detect = createLaunchShellDetector({
      collectProcesses: async () => {
        throw new Error("collector crashed");
      },
      startPid: 100,
      env: {},
      platform: "posix",
    });

    await expect(detect()).resolves.toEqual({
      status: "inconclusive",
      reason: "collector-error",
      detail: "collection-exception",
    });
  });
});
