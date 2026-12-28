import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type {
  ShellHistoryAdapter,
  ShellHistoryEntry,
  ShellHistoryIssue,
  ShellHistoryReadResult,
} from "./history-entries";

export type PowerShellPlatform = "windows" | "posix";

const HISTORY_FILENAME = "ConsoleHost_history.txt";

export interface PowerShellHistoryAdapterDependencies {
  env?: NodeJS.ProcessEnv;
  homeDirectory?: string;
  platform?: PowerShellPlatform;
  readFile?: (path: string) => Promise<Buffer>;
}

function defaultPlatform(): PowerShellPlatform {
  return process.platform === "win32" ? "windows" : "posix";
}

function nonEmpty(value: string | undefined): string | null {
  return value && value.trim().length > 0 ? value : null;
}

export function resolvePowerShellHistoryPath(
  env: NodeJS.ProcessEnv,
  homeDirectory: string,
  platform: PowerShellPlatform = defaultPlatform(),
): string {
  if (platform === "windows") {
    const appData =
      nonEmpty(env["APPDATA"]) ?? join(homeDirectory, "AppData", "Roaming");
    return join(
      appData,
      "Microsoft",
      "Windows",
      "PowerShell",
      "PSReadLine",
      HISTORY_FILENAME,
    );
  }

  const dataHome =
    nonEmpty(env["XDG_DATA_HOME"]) ?? join(homeDirectory, ".local", "share");
  return join(dataHome, "powershell", "PSReadLine", HISTORY_FILENAME);
}

export function parsePowerShellHistoryBytes(
  bytes: Uint8Array,
): ShellHistoryReadResult {
  let text = Buffer.from(bytes).toString("utf8");
  if (text.startsWith("\uFEFF")) {
    text = text.slice(1);
  }

  const lines = text.split(/\r\n|\n|\r/);
  if (lines.at(-1) === "") {
    lines.pop();
  }

  const entries: ShellHistoryEntry[] = [];
  const issues: ShellHistoryIssue[] = [];
  let pendingLines: string[] = [];
  let pendingStartLine = 0;

  lines.forEach((line, index) => {
    if (pendingLines.length === 0) {
      pendingStartLine = index;
    }

    if (line.endsWith("`")) {
      pendingLines.push(line.slice(0, -1));
      return;
    }

    if (pendingLines.length > 0) {
      entries.push({
        command: [...pendingLines, line].join("\n"),
        ordinal: entries.length + 1,
      });
      pendingLines = [];
      return;
    }

    entries.push({ command: line, ordinal: entries.length + 1 });
  });

  if (pendingLines.length > 0) {
    issues.push({
      kind: "malformed-entry",
      message: `Incomplete PowerShell history entry at line ${pendingStartLine + 1}`,
    });
  }

  return { status: "available", entries, issues };
}

export class PowerShellHistoryAdapter implements ShellHistoryAdapter {
  readonly family = "powershell" as const;

  constructor(
    private readonly dependencies: PowerShellHistoryAdapterDependencies = {},
  ) {}

  async readEntries(): Promise<ShellHistoryReadResult> {
    const env = this.dependencies.env ?? process.env;
    const homeDirectory = this.dependencies.homeDirectory ?? homedir();
    const platform = this.dependencies.platform ?? defaultPlatform();
    const reader = this.dependencies.readFile ?? readFile;
    const path = resolvePowerShellHistoryPath(env, homeDirectory, platform);

    try {
      return parsePowerShellHistoryBytes(await reader(path));
    } catch {
      return {
        status: "unavailable",
        entries: [],
        issues: [
          {
            kind: "source-unavailable",
            message: `PowerShell history is unavailable at ${path}`,
          },
        ],
      };
    }
  }
}

export {
  parsePowerShellHistoryBytes as parsePowershellHistoryBytes,
  PowerShellHistoryAdapter as PowershellHistoryAdapter,
  resolvePowerShellHistoryPath as resolvePowershellHistoryPath,
};
