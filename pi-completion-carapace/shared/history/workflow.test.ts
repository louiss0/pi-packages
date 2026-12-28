import { describe, expect, it, vi } from "vitest";

import type { HistoryCommandExecutionResult } from "./command-execution";
import type { ShellExecutionPlan, ShellFamily } from "./shell-profile";
import {
  getShellHistoryTitle,
  runHistoryPicker,
  SHELL_HISTORY_TITLES,
} from "./workflow";

function executionResult(): HistoryCommandExecutionResult {
  return {
    command: "echo one\necho two",
    stdout: "",
    stderr: "",
    code: 0,
    killed: false,
    output: "",
    truncated: false,
    limits: { maxOutputLines: 2000, maxOutputBytes: 51200 },
    notification: { type: "info", message: "Executed command" },
  };
}

const executionPlan: ShellExecutionPlan = {
  kind: "argv",
  executable: "bash",
  commandFlag: "-c",
};

describe("shell history picker metadata", () => {
  it("provides profile-specific picker titles", () => {
    expect(SHELL_HISTORY_TITLES).toEqual({
      bash: "Bash History",
      nushell: "Nushell History",
      powershell: "PowerShell History",
      zsh: "Zsh History",
      fish: "Fish History",
    });
    for (const family of Object.keys(SHELL_HISTORY_TITLES) as ShellFamily[]) {
      expect(getShellHistoryTitle(family)).toBe(SHELL_HISTORY_TITLES[family]);
    }
  });
});

describe("runHistoryPicker", () => {
  it("notifies actionably when auto launch-shell detection is inconclusive", async () => {
    const notify = vi.fn();
    const readHistory = vi.fn();
    const presentPicker = vi.fn();

    const result = await runHistoryPicker({
      cwd: "/project",
      profileSetting: "auto",
      resolveProfile: async () => ({
        status: "unavailable",
        source: "auto",
        reason: "detection-inconclusive",
        detail: "missing-ancestor",
      }),
      readHistory,
      presentPicker,
      executeCommand: vi.fn(),
      notify,
    });

    expect(result).toBeNull();
    expect(readHistory).not.toHaveBeenCalled();
    expect(presentPicker).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      "Could not detect the launching shell. Set the shellProfile setting to choose one explicitly.",
      "error",
    );
  });

  it("notifies when the selected shell executable is unavailable", async () => {
    const notify = vi.fn();

    const result = await runHistoryPicker({
      cwd: "/project",
      profileSetting: "fish",
      resolveProfile: async () => ({
        status: "unavailable",
        source: "explicit",
        family: "fish",
        reason: "executable-unavailable",
        detail: "fish",
      }),
      readHistory: vi.fn(),
      presentPicker: vi.fn(),
      executeCommand: vi.fn(),
      notify,
    });

    expect(result).toBeNull();
    expect(notify).toHaveBeenCalledWith(
      "Fish shell is unavailable (fish)",
      "error",
    );
  });

  it("reports unavailable history sources without opening the picker", async () => {
    const notify = vi.fn();
    const presentPicker = vi.fn();

    const result = await runHistoryPicker({
      cwd: "/project",
      profileSetting: "bash",
      resolveProfile: async () => ({
        status: "ready",
        source: "explicit",
        family: "bash",
        execution: executionPlan,
      }),
      readHistory: async () => ({
        status: "unavailable",
        entries: [],
        issues: [
          {
            kind: "source-unavailable",
            message: "Bash history is unavailable at /missing",
          },
        ],
      }),
      presentPicker,
      executeCommand: vi.fn(),
      notify,
    });

    expect(result).toBeNull();
    expect(presentPicker).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      "Bash history is unavailable at /missing",
      "error",
    );
  });

  it("uses a fallback message for unavailable history without issues", async () => {
    const notify = vi.fn();

    await runHistoryPicker({
      cwd: "/project",
      profileSetting: "zsh",
      resolveProfile: async () => ({
        status: "ready",
        source: "explicit",
        family: "zsh",
        execution: executionPlan,
      }),
      readHistory: async () => ({
        status: "unavailable",
        entries: [],
        issues: [],
      }),
      presentPicker: vi.fn(),
      executeCommand: vi.fn(),
      notify,
    });

    expect(notify).toHaveBeenCalledWith("Zsh history is unavailable", "error");
  });

  it("notifies without a detail suffix when an unavailable profile has no detail", async () => {
    const notify = vi.fn();

    await runHistoryPicker({
      cwd: "/project",
      profileSetting: "bash",
      resolveProfile: async () => ({
        status: "unavailable",
        source: "explicit",
        family: "bash",
        reason: "executable-unavailable",
      }),
      readHistory: vi.fn(),
      presentPicker: vi.fn(),
      executeCommand: vi.fn(),
      notify,
    });

    expect(notify).toHaveBeenCalledWith("Bash shell is unavailable", "error");
  });

  it("returns null when the picker reports an unknown item", async () => {
    const notify = vi.fn();
    const executeCommand = vi.fn();

    const result = await runHistoryPicker({
      cwd: "/project",
      profileSetting: "bash",
      resolveProfile: async () => ({
        status: "ready",
        source: "explicit",
        family: "bash",
        execution: executionPlan,
      }),
      readHistory: async () => ({
        status: "available",
        entries: [{ command: "git status", ordinal: 1 }],
        issues: [],
      }),
      presentPicker: async () => "not present",
      executeCommand,
      notify,
    });

    expect(result).toBeNull();
    expect(executeCommand).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("notifies when no entries remain after normalization", async () => {
    const notify = vi.fn();
    const presentPicker = vi.fn();

    const result = await runHistoryPicker({
      cwd: "/project",
      profileSetting: "bash",
      resolveProfile: async () => ({
        status: "ready",
        source: "explicit",
        family: "bash",
        execution: executionPlan,
      }),
      readHistory: async () => ({
        status: "available",
        entries: [
          { command: "pi list", ordinal: 1 },
          { command: "   ", ordinal: 2 },
        ],
        issues: [],
      }),
      presentPicker,
      executeCommand: vi.fn(),
      notify,
    });

    expect(result).toBeNull();
    expect(presentPicker).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      "No Bash history commands found",
      "info",
    );
  });

  it("presents normalized flattened items and executes the original multiline command", async () => {
    const notify = vi.fn();
    const presentPicker = vi.fn(async () => "echo one ⏎ echo two");
    const executeCommand = vi.fn(async () => executionResult());

    const result = await runHistoryPicker({
      cwd: "/project",
      profileSetting: "bash",
      resolveProfile: async () => ({
        status: "ready",
        source: "explicit",
        family: "bash",
        execution: executionPlan,
      }),
      readHistory: async () => ({
        status: "available",
        entries: [
          { command: "echo old", ordinal: 1 },
          { command: "pi list", ordinal: 2 },
          { command: "echo one\necho two", ordinal: 3 },
          { command: "git status", ordinal: 4 },
          { command: "git status", ordinal: 5 },
        ],
        issues: [
          {
            kind: "malformed-entry",
            message: "Ignored malformed entry",
          },
        ],
      }),
      presentPicker,
      executeCommand,
      notify,
    });

    expect(presentPicker).toHaveBeenCalledWith({
      title: "Bash History",
      items: ["git status", "echo one ⏎ echo two", "echo old"],
    });
    expect(executeCommand).toHaveBeenCalledWith(
      "echo one\necho two",
      "/project",
      executionPlan,
    );
    expect(notify).toHaveBeenCalledWith("Executed command", "info");
    expect(result?.command).toBe("echo one\necho two");
  });

  it("does nothing when the picker is cancelled", async () => {
    const notify = vi.fn();
    const executeCommand = vi.fn();

    const result = await runHistoryPicker({
      cwd: "/project",
      profileSetting: "bash",
      resolveProfile: async () => ({
        status: "ready",
        source: "explicit",
        family: "bash",
        execution: executionPlan,
      }),
      readHistory: async () => ({
        status: "available",
        entries: [{ command: "git status", ordinal: 1 }],
        issues: [],
      }),
      presentPicker: async () => null,
      executeCommand,
      notify,
    });

    expect(result).toBeNull();
    expect(executeCommand).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});
