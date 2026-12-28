import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Picker } from "@code-fixer-23/pi-form-components";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HistoryCommandExecutionResult } from "./command-execution";
import {
  createHistoryShortcutHandler,
  createShellHistoryAdapter,
  getShellHistoryTitle,
  presentShellHistoryPicker,
  runHistoryPicker,
  SHELL_HISTORY_TITLES,
  ShellHistoryPicker,
} from "./history-picker";
import type { ShellExecutionPlan, ShellFamily } from "./shell-profile";

type PickerTheme = ConstructorParameters<typeof Picker<string>>[2];
type PickerTui = ConstructorParameters<typeof Picker<string>>[3];

const theme: PickerTheme = {
  bold: (text) => text,
  fg: (_color, text) => text,
};
const tui: PickerTui = {
  requestRender: vi.fn(),
};
const tempDirectories: string[] = [];

async function makeTempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-history-picker-"));
  tempDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of tempDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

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

  it("renders the profile title and flattened command items", () => {
    const done = vi.fn();
    const picker = new ShellHistoryPicker(
      {
        items: ["git status", "echo one ⏎ echo two"],
        title: "Bash History",
      },
      theme,
      tui,
      done,
    );

    const rendered = picker.render(100).join("\n");

    expect(rendered).toContain("Bash History");
    expect(rendered).toContain("git status");
    expect(rendered).toContain("echo one ⏎ echo two");
  });

  it("presents the shared picker as a centered overlay", async () => {
    const custom = vi.fn(
      async (
        factory: (
          tui: PickerTui,
          theme: PickerTheme,
          keybindings: unknown,
          done: (value: string | null) => void,
        ) => unknown,
      ) => {
        const component = factory(tui, theme, {}, vi.fn());
        expect(component).toBeInstanceOf(ShellHistoryPicker);
        return "git status";
      },
    );

    const result = await presentShellHistoryPicker(
      { ui: { custom } } as unknown as Pick<ExtensionContext, "ui">,
      { items: ["git status"], title: "Bash History" },
    );

    expect(custom).toHaveBeenCalledWith(expect.any(Function), {
      overlay: true,
      overlayOptions: { anchor: "center", width: "70%" },
    });
    expect(result).toBe("git status");
  });
});

describe("createShellHistoryAdapter", () => {
  it.each(["bash", "zsh", "fish", "nushell", "powershell"] as const)(
    "creates the %s adapter",
    (family) => {
      const exec = vi.fn(async () => ({
        stdout: "[]",
        stderr: "",
        code: 0,
        killed: false,
        truncated: false,
      }));

      expect(createShellHistoryAdapter(family, exec).family).toBe(family);
    },
  );

  it("passes the executor to the Nushell adapter", async () => {
    const exec = vi.fn(async () => ({
      stdout: '["git status"]\n',
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    }));
    const adapter = createShellHistoryAdapter("nushell", exec);

    const result = await adapter.readEntries();

    expect(exec).toHaveBeenCalledWith("nu", [
      "-c",
      "history | get command | to json --raw",
    ]);
    expect(result.entries).toEqual([{ command: "git status", ordinal: 1 }]);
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

describe("createHistoryShortcutHandler", () => {
  it("reads the profile setting against cwd and runs the picker flow", async () => {
    const notify = vi.fn();
    const readSetting = vi.fn(
      (_extensionName: string, _settingId: string, defaultValue: string) =>
        defaultValue === "auto" ? "fish" : defaultValue,
    );
    const resolveProfile = vi.fn(async () => ({
      status: "ready" as const,
      source: "explicit" as const,
      family: "fish" as const,
      execution: executionPlan,
    }));
    const adapter = {
      family: "fish" as const,
      readEntries: async () => ({
        status: "available" as const,
        entries: [{ command: "git status", ordinal: 1 }],
        issues: [],
      }),
    };
    const createHistoryAdapter = vi.fn(() => adapter);
    const presentPicker = vi.fn(async () => "git status");
    const executeCommand = vi.fn(async () => executionResult());
    const pi = {
      exec: vi.fn(async () => ({
        stdout: "",
        stderr: "",
        code: 0,
        killed: false,
        truncated: false,
      })),
    } as unknown as ExtensionAPI;
    const ctx = {
      cwd: "/project",
      ui: { notify, custom: vi.fn() },
    } as unknown as ExtensionContext;

    const handler = createHistoryShortcutHandler(pi, {
      readSetting,
      resolveProfile,
      createHistoryAdapter,
      presentPicker,
      executeCommand,
    });
    await handler(ctx);

    expect(readSetting).toHaveBeenCalledWith(
      "pi-completion-carapace",
      "shellProfile",
      "auto",
      { cwd: "/project" },
    );
    expect(resolveProfile).toHaveBeenCalledWith("fish");
    expect(createHistoryAdapter).toHaveBeenCalledWith(
      "fish",
      expect.any(Function),
    );
    expect(presentPicker).toHaveBeenCalledWith(ctx, {
      title: "Fish History",
      items: ["git status"],
    });
    expect(executeCommand).toHaveBeenCalledWith(
      "git status",
      "/project",
      executionPlan,
    );
    expect(notify).toHaveBeenCalledWith("Executed command", "info");
  });

  it("notifies errors thrown while opening or running the picker", async () => {
    const notify = vi.fn();
    const pi = {
      exec: vi.fn(),
    } as unknown as ExtensionAPI;
    const ctx = {
      cwd: "/project",
      ui: { notify, custom: vi.fn() },
    } as unknown as ExtensionContext;
    const handler = createHistoryShortcutHandler(pi, {
      readSetting: () => "bash",
      resolveProfile: async () => {
        throw new Error("profile resolution failed");
      },
    });

    await handler(ctx);

    expect(notify).toHaveBeenCalledWith("profile resolution failed", "error");
  });

  it("uses the fallback error message for non-Error failures", async () => {
    const notify = vi.fn();
    const pi = { exec: vi.fn() } as unknown as ExtensionAPI;
    const ctx = {
      cwd: "/project",
      ui: { notify, custom: vi.fn() },
    } as unknown as ExtensionContext;
    const handler = createHistoryShortcutHandler(pi, {
      readSetting: () => "bash",
      resolveProfile: async () => {
        throw "";
      },
    });

    await handler(ctx);

    expect(notify).toHaveBeenCalledWith(
      "Failed to open shell history",
      "error",
    );
  });

  it("wires default settings, adapter, picker, and execution through pi.exec", async () => {
    const directory = await makeTempDirectory();
    await mkdir(join(directory, ".pi"), { recursive: true });
    await writeFile(
      join(directory, ".pi", "settings-extensions.json"),
      JSON.stringify({
        "pi-completion-carapace": {
          shellProfile: "nushell",
        },
      }),
    );

    const notify = vi.fn();
    const custom = vi.fn(async () => "git status");
    const exec = vi.fn(async (_command: string, args: string[]) =>
      args[1] === "history | get command | to json --raw"
        ? {
            stdout: '["git status"]\n',
            stderr: "",
            code: 0,
            killed: false,
            truncated: false,
          }
        : {
            stdout: "executed",
            stderr: "",
            code: 0,
            killed: false,
            truncated: false,
          },
    );
    const pi = { exec } as unknown as ExtensionAPI;
    const ctx = {
      cwd: directory,
      ui: { notify, custom },
    } as unknown as ExtensionContext;
    const handler = createHistoryShortcutHandler(pi, {
      resolveProfile: async () => ({
        status: "ready",
        source: "explicit",
        family: "nushell",
        execution: {
          kind: "argv",
          executable: "nu",
          commandFlag: "-c",
        },
      }),
    });

    await handler(ctx);

    expect(exec).toHaveBeenNthCalledWith(1, "nu", [
      "-c",
      "history | get command | to json --raw",
    ]);
    expect(exec).toHaveBeenNthCalledWith(2, "nu", ["-c", "git status"], {
      cwd: directory,
    });
    expect(custom).toHaveBeenCalledWith(expect.any(Function), {
      overlay: true,
      overlayOptions: { anchor: "center", width: "70%" },
    });
    expect(notify).toHaveBeenCalledWith(
      "Executed: git status\nExit code: 0\nexecuted",
      "info",
    );
  });
});
