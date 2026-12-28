import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
import { getSetting } from "@juanibiapina/pi-extension-settings";

import type { ShellExecutionPlan } from "./shell-profile";

export const EXTENSION_NAME = "pi-completion-carapace";
export const OUTPUT_PREVIEW_MAX_LINES = 40;
export const OUTPUT_PREVIEW_MAX_BYTES = 4 * 1024;

export interface OutputLimitSettings {
  maxOutputLines: number;
  maxOutputBytes: number;
}

export interface CommandExecutionResult {
  stdout: string;
  stderr: string;
  code: number;
  killed: boolean;
  truncated: boolean;
}

export type ArgvCommandExec = (
  command: string,
  args: string[],
  options?: { cwd?: string },
) => Promise<CommandExecutionResult>;

export type ReadOutputSetting = (
  extensionName: string,
  settingId: string,
  defaultValue: string,
  options: { cwd: string },
) => string;

export interface ShellPlanExecutionDependencies {
  exec?: ArgvCommandExec;
}

export interface HistoryExecutionDependencies {
  exec?: ArgvCommandExec;
  readSetting?: ReadOutputSetting;
  tempDirectory?: string;
  writeSpillFile?: (path: string, content: string) => Promise<void>;
  now?: () => number;
  createUniqueId?: () => string;
}

export interface ExecuteHistoryCommandOptions {
  command: string;
  cwd: string;
  execution: ShellExecutionPlan;
  limits?: OutputLimitSettings;
}

export interface ExecutionNotification {
  type: "info" | "error";
  message: string;
}

export interface ExecutionNotificationDetails {
  command: string;
  code: number;
  output: string;
  truncated: boolean;
  outputPath?: string;
  spillError?: string;
  totalLines: number;
  totalBytes: number;
  preview?: string;
  previewLines?: number;
  previewBytes?: number;
}

export interface HistoryCommandExecutionResult {
  command: string;
  stdout: string;
  stderr: string;
  code: number;
  killed: boolean;
  output: string;
  truncated: boolean;
  outputPath?: string;
  spillError?: string;
  limits: OutputLimitSettings;
  notification: ExecutionNotification;
}

export function parsePositiveSetting(
  value: string | undefined,
  fallback: number,
): number {
  const trimmed = value?.trim() ?? "";
  if (!/^\d+$/.test(trimmed)) {
    return fallback;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveOutputLimitSettings(
  cwd: string,
  readSetting: ReadOutputSetting = getSetting,
): OutputLimitSettings {
  return {
    maxOutputLines: parsePositiveSetting(
      readSetting(EXTENSION_NAME, "maxOutputLines", String(DEFAULT_MAX_LINES), {
        cwd,
      }),
      DEFAULT_MAX_LINES,
    ),
    maxOutputBytes: parsePositiveSetting(
      readSetting(EXTENSION_NAME, "maxOutputBytes", String(DEFAULT_MAX_BYTES), {
        cwd,
      }),
      DEFAULT_MAX_BYTES,
    ),
  };
}

export function formatCanonicalOutput(stdout: string, stderr: string): string {
  return [stdout, stderr]
    .filter((stream) => stream.length > 0)
    .join("\n")
    .trim();
}

export function createOutputSpillPath(
  tempDirectory: string,
  timestamp: number,
  uniqueId: string,
): string {
  return join(
    tempDirectory,
    `pi-completion-carapace-output_${timestamp}_${uniqueId}.txt`,
  );
}

function defaultArgvExec(
  command: string,
  args: string[],
  options?: { cwd?: string },
): Promise<CommandExecutionResult> {
  return new Promise((resolve) => {
    const cwd = options?.cwd;
    execFile(
      command,
      args,
      {
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 256 * 1024 * 1024,
        ...(cwd === undefined ? {} : { cwd }),
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            stdout,
            stderr: stderr || error.message,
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function executeShellPlan(
  command: string,
  cwd: string,
  execution: ShellExecutionPlan,
  dependencies: ShellPlanExecutionDependencies = {},
): Promise<CommandExecutionResult> {
  if (execution.kind === "bash-operations") {
    const chunks: Buffer[] = [];
    try {
      const result = await execution.operations.exec(command, cwd, {
        onData: (data) => {
          chunks.push(Buffer.from(data));
        },
      });
      return {
        stdout: Buffer.concat(chunks).toString("utf8"),
        stderr: "",
        code: result.exitCode ?? 1,
        killed: false,
        truncated: false,
      };
    } catch (error) {
      return {
        stdout: Buffer.concat(chunks).toString("utf8"),
        stderr: errorMessage(error),
        code: 1,
        killed: false,
        truncated: false,
      };
    }
  }

  const exec = dependencies.exec ?? defaultArgvExec;
  try {
    const result = await exec(
      execution.executable,
      [execution.commandFlag, command],
      { cwd },
    );
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      code: result.code,
      killed: Boolean(result.killed),
      truncated: Boolean(result.truncated),
    };
  } catch (error) {
    return {
      stdout: "",
      stderr: errorMessage(error),
      code: 1,
      killed: false,
      truncated: false,
    };
  }
}

export function formatExecutionNotification(
  details: ExecutionNotificationDetails,
): ExecutionNotification {
  const type = details.code === 0 ? "info" : "error";

  if (!details.truncated) {
    const message =
      details.output.length > 0
        ? `Executed: ${details.command}\nExit code: ${details.code}\n${details.output}`
        : `Executed: ${details.command}\n(command exited with code ${details.code})`;
    return { type, message };
  }

  const lines = [`Executed: ${details.command}`, `Exit code: ${details.code}`];
  if (details.outputPath !== undefined) {
    lines.push(`Full output saved to: ${details.outputPath}`);
  } else if (details.spillError !== undefined) {
    lines.push(`Full output could not be saved: ${details.spillError}`);
  }
  lines.push(
    `Output lines: ${details.totalLines}`,
    `Output bytes: ${details.totalBytes}`,
    `Tail preview (${details.previewLines ?? 0} lines, ${details.previewBytes ?? 0} bytes):`,
    details.preview ?? "",
  );
  return { type, message: lines.join("\n") };
}

async function defaultWriteSpillFile(
  path: string,
  content: string,
): Promise<void> {
  await writeFile(path, content, { encoding: "utf8", mode: 0o600 });
}

export async function executeHistoryCommand(
  options: ExecuteHistoryCommandOptions,
  dependencies: HistoryExecutionDependencies = {},
): Promise<HistoryCommandExecutionResult> {
  const raw = await executeShellPlan(
    options.command,
    options.cwd,
    options.execution,
    dependencies,
  );
  const limits =
    options.limits ??
    resolveOutputLimitSettings(
      options.cwd,
      dependencies.readSetting ?? getSetting,
    );
  const output = formatCanonicalOutput(raw.stdout, raw.stderr);
  const truncation = truncateTail(output, {
    maxLines: limits.maxOutputLines,
    maxBytes: limits.maxOutputBytes,
  });

  const base = {
    command: options.command,
    stdout: raw.stdout,
    stderr: raw.stderr,
    code: raw.code,
    killed: raw.killed,
    output,
    limits,
  };

  if (!truncation.truncated) {
    return {
      ...base,
      truncated: false,
      notification: formatExecutionNotification({
        command: options.command,
        code: raw.code,
        output,
        truncated: false,
        totalLines: truncation.totalLines,
        totalBytes: truncation.totalBytes,
      }),
    };
  }

  const preview = truncateTail(output, {
    maxLines: OUTPUT_PREVIEW_MAX_LINES,
    maxBytes: OUTPUT_PREVIEW_MAX_BYTES,
  });
  const tempDirectory = dependencies.tempDirectory ?? tmpdir();
  const timestamp = (dependencies.now ?? Date.now)();
  const uniqueId = (dependencies.createUniqueId ?? randomUUID)();
  const outputPath = createOutputSpillPath(tempDirectory, timestamp, uniqueId);
  const writeSpillFile = dependencies.writeSpillFile ?? defaultWriteSpillFile;
  let spillError: string | undefined;
  try {
    await writeSpillFile(outputPath, output);
  } catch (error) {
    spillError = errorMessage(error);
  }

  const notification = formatExecutionNotification({
    command: options.command,
    code: raw.code,
    output,
    truncated: true,
    ...(spillError === undefined ? { outputPath } : { spillError }),
    totalLines: truncation.totalLines,
    totalBytes: truncation.totalBytes,
    preview: preview.content,
    previewLines: preview.outputLines,
    previewBytes: preview.outputBytes,
  });

  return {
    ...base,
    truncated: true,
    ...(spillError === undefined ? { outputPath } : { spillError }),
    notification,
  };
}
