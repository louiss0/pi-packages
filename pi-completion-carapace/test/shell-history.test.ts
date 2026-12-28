import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Picker } from "@code-fixer-23/pi-form-components";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import piShellHistory, {
  createShellHistoryAdapter,
  type ShellHistoryExtensionDependencies,
  ShellHistoryPicker,
} from "../extensions/shell-history";
import type { HistoryCommandExecutionResult } from "../shared/history/command-execution";
import type { ShellExecutionPlan } from "../shared/history/shell-profile";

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
  const directory = await mkdtemp(
    join(tmpdir(), "pi-shell-history-entrypoint-"),
  );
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

function registerShellHistory(
  exec: ReturnType<typeof vi.fn> = vi.fn(),
  dependencies?: ShellHistoryExtensionDependencies,
) {
  const emit = vi.fn();
  const registerShortcut = vi.fn();
  const on = vi.fn();
  const pi = {
    exec,
    events: { emit },
    registerShortcut,
    on,
  } as unknown as ExtensionAPI;

  piShellHistory(pi, dependencies);

  const shortcut = registerShortcut.mock.calls[0]?.[1] as
    | { description: string; handler: (ctx: ExtensionContext) => Promise<void> }
    | undefined;
  return { emit, registerShortcut, on, shortcut };
}

describe("shell-history entrypoint", () => {
  it("registers shell-history settings and the Ctrl+H shortcut", () => {
    const { emit, registerShortcut, on, shortcut } = registerShellHistory();

    expect(on).not.toHaveBeenCalled();
    expect(registerShortcut).toHaveBeenCalledWith("ctrl+h", {
      description: "Show recent shell history",
      handler: expect.any(Function),
    });
    expect(shortcut).toBeDefined();
    expect(emit).toHaveBeenCalledWith("pi-extension-settings:register", {
      name: "pi-completion-carapace",
      settings: [
        {
          id: "shellProfile",
          label: "Shell Profile",
          description:
            "Shell used for history matching and direct execution; auto strictly uses the detected launching shell",
          defaultValue: "auto",
          values: ["auto", "bash", "nushell", "powershell", "zsh", "fish"],
        },
        {
          id: "maxOutputLines",
          label: "Maximum Output Lines",
          description:
            "Maximum output lines before the full output is written to a temporary file",
          defaultValue: String(DEFAULT_MAX_LINES),
        },
        {
          id: "maxOutputBytes",
          label: "Maximum Output Bytes",
          description:
            "Maximum output bytes before the full output is written to a temporary file",
          defaultValue: String(DEFAULT_MAX_BYTES),
        },
      ],
    });
  });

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
    const { shortcut } = registerShellHistory(vi.fn(), {
      readSetting,
      resolveProfile,
      createHistoryAdapter,
      presentPicker,
      executeCommand,
    });
    const ctx = {
      cwd: "/project",
      ui: { notify, custom: vi.fn() },
    } as unknown as ExtensionContext;

    await shortcut!.handler(ctx);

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
    const { shortcut } = registerShellHistory(vi.fn(), {
      readSetting: () => "bash",
      resolveProfile: async () => {
        throw new Error("profile resolution failed");
      },
    });
    const ctx = {
      cwd: "/project",
      ui: { notify, custom: vi.fn() },
    } as unknown as ExtensionContext;

    await shortcut!.handler(ctx);

    expect(notify).toHaveBeenCalledWith("profile resolution failed", "error");
  });

  it("uses the fallback error message for non-Error failures", async () => {
    const notify = vi.fn();
    const { shortcut } = registerShellHistory(vi.fn(), {
      readSetting: () => "bash",
      resolveProfile: async () => {
        throw "";
      },
    });
    const ctx = {
      cwd: "/project",
      ui: { notify, custom: vi.fn() },
    } as unknown as ExtensionContext;

    await shortcut!.handler(ctx);

    expect(notify).toHaveBeenCalledWith(
      "Failed to open shell history",
      "error",
    );
  });

  it("presents the shared picker as a centered overlay with profile title and flattened items", async () => {
    const notify = vi.fn();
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
        const rendered = (component as ShellHistoryPicker)
          .render(100)
          .join("\n");
        expect(rendered).toContain("Bash History");
        expect(rendered).toContain("git status");
        expect(rendered).toContain("echo one ⏎ echo two");
        return "git status";
      },
    );
    const { shortcut } = registerShellHistory(vi.fn(), {
      readSetting: () => "bash",
      resolveProfile: async () => ({
        status: "ready",
        source: "explicit",
        family: "bash",
        execution: executionPlan,
      }),
      createHistoryAdapter: () => ({
        family: "bash",
        readEntries: async () => ({
          status: "available",
          entries: [
            { command: "git status", ordinal: 1 },
            { command: "echo one\necho two", ordinal: 2 },
          ],
          issues: [],
        }),
      }),
      executeCommand: vi.fn(async () => executionResult()),
    });
    const ctx = {
      cwd: "/project",
      ui: { notify, custom },
    } as unknown as ExtensionContext;

    await shortcut!.handler(ctx);

    expect(custom).toHaveBeenCalledWith(expect.any(Function), {
      overlay: true,
      overlayOptions: { anchor: "center", width: "70%" },
    });
    expect(notify).toHaveBeenCalledWith("Executed command", "info");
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
    const { shortcut } = registerShellHistory(exec, {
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
    const ctx = {
      cwd: directory,
      ui: { notify, custom },
    } as unknown as ExtensionContext;

    await shortcut!.handler(ctx);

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

  it("reads output limit settings and spills oversized output through Pi truncation", async () => {
    const directory = await makeTempDirectory();
    await mkdir(join(directory, ".pi"), { recursive: true });
    await writeFile(
      join(directory, ".pi", "settings-extensions.json"),
      JSON.stringify({
        "pi-completion-carapace": {
          shellProfile: "nushell",
          maxOutputLines: "1",
          maxOutputBytes: "1000",
        },
      }),
    );

    const notify = vi.fn();
    const custom = vi.fn(async () => "echo two");
    const exec = vi.fn(async (_command: string, args: string[]) =>
      args[1] === "history | get command | to json --raw"
        ? {
            stdout: '["echo two"]\n',
            stderr: "",
            code: 0,
            killed: false,
            truncated: false,
          }
        : {
            stdout: "one\ntwo",
            stderr: "",
            code: 0,
            killed: false,
            truncated: false,
          },
    );
    const { shortcut } = registerShellHistory(exec, {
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
    const ctx = {
      cwd: directory,
      ui: { notify, custom },
    } as unknown as ExtensionContext;

    await shortcut!.handler(ctx);

    const message = notify.mock.calls[0]?.[0] as string;
    const outputPath = /Full output saved to: (.+)/.exec(message)?.[1];
    expect(outputPath).toBeDefined();
    expect(message).toContain("Output lines: 2");
    expect(message).toContain("Tail preview (2 lines");
    await expect(readFile(outputPath!, "utf8")).resolves.toBe("one\ntwo");
    await rm(outputPath!, { force: true });
  });

  it("resolves the default Bash profile through Pi local Bash operations", async () => {
    const directory = await makeTempDirectory();
    const historyPath = join(directory, "bash_history");
    await writeFile(historyPath, "echo bash\n");
    const originalHistfile = process.env["HISTFILE"];
    process.env["HISTFILE"] = historyPath;
    try {
      const notify = vi.fn();
      const presentPicker = vi.fn(async () => null);
      const { shortcut } = registerShellHistory(vi.fn(), {
        readSetting: () => "bash",
        presentPicker,
      });
      const ctx = {
        cwd: directory,
        ui: { notify, custom: vi.fn() },
      } as unknown as ExtensionContext;

      await shortcut!.handler(ctx);

      expect(presentPicker).toHaveBeenCalledWith(ctx, {
        title: "Bash History",
        items: ["echo bash"],
      });
    } finally {
      if (originalHistfile === undefined) {
        delete process.env["HISTFILE"];
      } else {
        process.env["HISTFILE"] = originalHistfile;
      }
    }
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
