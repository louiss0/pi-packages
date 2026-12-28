import { execFile } from "node:child_process";

import type {
  ShellHistoryAdapter,
  ShellHistoryEntry,
  ShellHistoryIssue,
  ShellHistoryReadResult,
} from "./history-entries";

const NU_HISTORY_SCRIPT = "history | get command | to json --raw";

export interface NuHistoryExecResult {
  stdout: string;
  stderr: string;
  code: number;
  killed: boolean;
  truncated: boolean;
}

export type NuHistoryExec = (
  command: string,
  args: string[],
) => Promise<NuHistoryExecResult>;

export interface NushellHistoryAdapterDependencies {
  exec?: NuHistoryExec;
}

function defaultExec(
  command: string,
  args: string[],
): Promise<NuHistoryExecResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            stdout,
            stderr,
            code: typeof error.code === "number" ? error.code : 1,
            killed: Boolean(error.killed),
            truncated: false,
          });
          return;
        }
        resolve({
          stdout,
          stderr,
          code: 0,
          killed: false,
          truncated: false,
        });
      },
    );
  });
}

function parseJsonArray(stdout: string): unknown[] | null {
  const candidates = [stdout.trim()];
  const lastLine = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .at(-1);
  if (lastLine) {
    candidates.push(lastLine);
  }

  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function parseNushellHistoryOutput(
  stdout: string,
): ShellHistoryReadResult {
  const values = parseJsonArray(stdout);
  if (!values) {
    return {
      status: "available",
      entries: [],
      issues: [
        {
          kind: "malformed-entry",
          message: "Malformed Nu history output",
        },
      ],
    };
  }

  const entries: ShellHistoryEntry[] = [];
  const issues: ShellHistoryIssue[] = [];
  values.forEach((value, index) => {
    if (typeof value !== "string") {
      issues.push({
        kind: "malformed-entry",
        message: `Malformed Nu history entry at index ${index}`,
      });
      return;
    }
    entries.push({ command: value, ordinal: entries.length + 1 });
  });

  return { status: "available", entries, issues };
}

function unavailableResult(): ShellHistoryReadResult {
  return {
    status: "unavailable",
    entries: [],
    issues: [
      {
        kind: "source-unavailable",
        message: "Nu history is unavailable",
      },
    ],
  };
}

export class NushellHistoryAdapter implements ShellHistoryAdapter {
  readonly family = "nushell" as const;

  constructor(
    private readonly dependencies: NushellHistoryAdapterDependencies = {},
  ) {}

  async readEntries(): Promise<ShellHistoryReadResult> {
    const exec = this.dependencies.exec ?? defaultExec;
    try {
      const result = await exec("nu", ["-c", NU_HISTORY_SCRIPT]);
      if (result.code !== 0 || result.killed || result.truncated) {
        return unavailableResult();
      }
      return parseNushellHistoryOutput(result.stdout);
    } catch {
      return unavailableResult();
    }
  }
}
