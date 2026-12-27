import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  getConfiguredShellProfile,
  resolveShellExecution,
  resolveShellProfile,
  selectShellProfile,
  type ShellFamily,
} from "./shell-profile";

function executableFinder(paths: Partial<Record<string, string>>) {
  return vi.fn((executable: string) => paths[executable] ?? null);
}

describe("resolveShellExecution", () => {
  it("uses Pi Bash operations for the Bash profile", () => {
    const operations = { exec: vi.fn() };
    const createBashOperations = vi.fn(() => operations);

    const result = resolveShellExecution("bash", {
      createBashOperations,
      findExecutableOnPath: executableFinder({}),
    });

    expect(createBashOperations).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      status: "ready",
      family: "bash",
      execution: { kind: "bash-operations", operations },
    });
  });

  it.each([
    ["nushell", "nu", "/usr/bin/nu"],
    ["zsh", "zsh", "/usr/bin/zsh"],
    ["fish", "fish", "/usr/bin/fish"],
  ] as Array<[ShellFamily, string, string]>)(
    "resolves %s through PATH with shell-default command execution",
    (family, executableName, executablePath) => {
      const findExecutableOnPath = executableFinder({
        [executableName]: executablePath,
      });

      const result = resolveShellExecution(family, {
        createBashOperations: vi.fn(),
        findExecutableOnPath,
      });

      expect(result).toEqual({
        status: "ready",
        family,
        execution: {
          kind: "argv",
          executable: executablePath,
          commandFlag: "-c",
        },
      });
    },
  );

  it("prefers pwsh for PowerShell and uses -Command", () => {
    const findExecutableOnPath = executableFinder({
      pwsh: "C:/Program Files/PowerShell/7/pwsh.exe",
      powershell: "C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
    });

    const result = resolveShellExecution("powershell", {
      createBashOperations: vi.fn(),
      findExecutableOnPath,
    });

    expect(findExecutableOnPath).toHaveBeenNthCalledWith(1, "pwsh");
    expect(result).toEqual({
      status: "ready",
      family: "powershell",
      execution: {
        kind: "argv",
        executable: "C:/Program Files/PowerShell/7/pwsh.exe",
        commandFlag: "-Command",
      },
    });
  });

  it("falls back to Windows PowerShell when pwsh is unavailable", () => {
    const findExecutableOnPath = executableFinder({
      powershell: "C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
    });

    const result = resolveShellExecution("powershell", {
      createBashOperations: vi.fn(),
      findExecutableOnPath,
    });

    expect(findExecutableOnPath).toHaveBeenNthCalledWith(1, "pwsh");
    expect(findExecutableOnPath).toHaveBeenNthCalledWith(2, "powershell");
    expect(result.status).toBe("ready");
    if (result.status === "ready" && result.execution.kind === "argv") {
      expect(result.execution.executable).toBe(
        "C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
      );
    }
  });

  it("reports an unavailable executable without falling back to another family", () => {
    const result = resolveShellExecution("zsh", {
      createBashOperations: vi.fn(),
      findExecutableOnPath: executableFinder({}),
    });

    expect(result).toEqual({
      status: "unavailable",
      family: "zsh",
      reason: "executable-unavailable",
      detail: "zsh",
    });
  });
});

describe("selectShellProfile", () => {
  it("uses an explicit profile without invoking launch-shell detection", async () => {
    const detectLaunchShell = vi.fn(async () => {
      throw new Error("detection must not run");
    });

    const result = await selectShellProfile("zsh", { detectLaunchShell });

    expect(result).toEqual({
      status: "selected",
      source: "explicit",
      family: "zsh",
    });
    expect(detectLaunchShell).not.toHaveBeenCalled();
  });

  it("uses a confidently detected shell in auto mode", async () => {
    const result = await selectShellProfile("auto", {
      detectLaunchShell: async () => ({
        status: "confident",
        family: "nushell",
        executable: "nu",
        depth: 1,
        corroboratedByNuVersion: true,
      }),
    });

    expect(result).toEqual({
      status: "selected",
      source: "auto",
      family: "nushell",
    });
  });

  it("returns an actionable unavailable state when auto detection is inconclusive", async () => {
    const result = await selectShellProfile("auto", {
      detectLaunchShell: async () => ({
        status: "inconclusive",
        reason: "opaque-or-unsupported-boundary",
        detail: "devin.exe",
      }),
    });

    expect(result).toEqual({
      status: "unavailable",
      source: "auto",
      reason: "detection-inconclusive",
      detail: "devin.exe",
    });
  });
});

describe("resolveShellProfile", () => {
  it("combines explicit selection with matching execution resolution", async () => {
    const result = await resolveShellProfile("nushell", {
      detectLaunchShell: vi.fn(),
      execution: {
        createBashOperations: vi.fn(),
        findExecutableOnPath: executableFinder({ nu: "/usr/bin/nu" }),
      },
    });

    expect(result).toMatchObject({
      status: "ready",
      source: "explicit",
      family: "nushell",
      execution: { kind: "argv", executable: "/usr/bin/nu", commandFlag: "-c" },
    });
  });

  it("does not resolve another shell when the explicit executable is unavailable", async () => {
    const result = await resolveShellProfile("fish", {
      detectLaunchShell: vi.fn(),
      execution: {
        createBashOperations: vi.fn(),
        findExecutableOnPath: executableFinder({ bash: "/bin/bash" }),
      },
    });

    expect(result).toMatchObject({
      status: "unavailable",
      source: "explicit",
      family: "fish",
      reason: "executable-unavailable",
    });
  });

  it("does not invoke execution resolution when auto detection fails", async () => {
    const findExecutableOnPath = executableFinder({ bash: "/bin/bash" });
    const result = await resolveShellProfile("auto", {
      detectLaunchShell: async () => ({
        status: "inconclusive",
        reason: "collector-error",
        detail: "timeout",
      }),
      execution: {
        createBashOperations: vi.fn(),
        findExecutableOnPath,
      },
    });

    expect(result).toMatchObject({
      status: "unavailable",
      source: "auto",
      reason: "detection-inconclusive",
    });
    expect(findExecutableOnPath).not.toHaveBeenCalled();
  });
});

describe("getConfiguredShellProfile", () => {
  it("reads the explicit extension setting with local-over-global precedence", () => {
    const readSetting = vi.fn(() => "fish");

    expect(getConfiguredShellProfile(readSetting)).toBe("fish");
    expect(readSetting).toHaveBeenCalledWith(
      "pi-completion-carapace",
      "shellProfile",
      "auto",
    );
  });

  it.each(["auto", "bash", "nushell", "powershell", "zsh", "fish"] as const)(
    "accepts the supported setting value %s",
    (value) => {
      expect(getConfiguredShellProfile(() => value)).toBe(value);
    },
  );

  it("uses auto for unrecognized manually edited values", () => {
    expect(getConfiguredShellProfile(() => "cmd")).toBe("auto");
  });
});

describe("shell profile edge coverage", () => {
  it("resolves Bash through Pi's default local Bash operations", () => {
    const result = resolveShellExecution("bash");

    expect(result.status).toBe("ready");
    if (result.status === "ready") {
      expect(result.execution.kind).toBe("bash-operations");
    }
  });

  it("reports Bash unavailable when Pi Bash resolution throws", () => {
    const result = resolveShellExecution("bash", {
      createBashOperations: () => {
        throw new Error("bash unavailable");
      },
      findExecutableOnPath: executableFinder({}),
    });

    expect(result).toEqual({
      status: "unavailable",
      family: "bash",
      reason: "executable-unavailable",
      detail: "bash",
    });
  });

  it("uses the detection reason when no boundary detail exists", async () => {
    await expect(
      selectShellProfile("auto", {
        detectLaunchShell: async () => ({
          status: "inconclusive",
          reason: "depth-limit",
        }),
      }),
    ).resolves.toEqual({
      status: "unavailable",
      source: "auto",
      reason: "detection-inconclusive",
      detail: "depth-limit",
    });
  });
});

describe("default PATH executable resolution", () => {
  function withControlledPath(directory: string, run: () => void) {
    const originalPath = process.env["PATH"];
    const systemPath =
      process.platform === "win32"
        ? join(process.env["SystemRoot"] ?? "C:/Windows", "System32")
        : `/usr/bin${delimiter}/bin`;
    process.env["PATH"] = `${directory}${delimiter}${systemPath}`;
    try {
      run();
    } finally {
      if (originalPath === undefined) {
        delete process.env["PATH"];
      } else {
        process.env["PATH"] = originalPath;
      }
    }
  }

  it("finds a supported shell executable through PATH", () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-completion-path-"));
    try {
      const executable = join(
        directory,
        process.platform === "win32" ? "fish.exe" : "fish",
      );
      writeFileSync(executable, "");
      chmodSync(executable, 0o755);

      withControlledPath(directory, () => {
        const result = resolveShellExecution("fish");
        expect(result.status).toBe("ready");
        if (result.status === "ready" && result.execution.kind === "argv") {
          expect(result.execution.executable).toBe(executable);
        }
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("returns unavailable when PATH has no matching shell executable", () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-completion-empty-path-"));
    try {
      withControlledPath(directory, () => {
        expect(resolveShellExecution("fish")).toEqual({
          status: "unavailable",
          family: "fish",
          reason: "executable-unavailable",
          detail: "fish",
        });
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("shell profile detection exception handling", () => {
  it("treats a rejected auto detection as unavailable", async () => {
    await expect(
      selectShellProfile("auto", {
        detectLaunchShell: async () => {
          throw new Error("detector crashed");
        },
      }),
    ).resolves.toEqual({
      status: "unavailable",
      source: "auto",
      reason: "detection-inconclusive",
      detail: "detection-exception",
    });
  });
});
