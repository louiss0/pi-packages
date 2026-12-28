import { execFile } from "node:child_process";
import { readFile, readlink, stat } from "node:fs/promises";
import { join } from "node:path";

import type { ShellFamily } from "./shell-profile";

export interface ProcessAncestorRow {
  pid: number;
  ppid: number;
  name?: string | undefined;
  executablePath?: string | undefined;
  commandLine?: string | undefined;
  argv?: string[] | undefined;
  createdAt?: number | undefined;
}

export interface ClassifyAncestorOptions {
  startPid: number;
  env: NodeJS.ProcessEnv;
  platform: "windows" | "posix";
}

export type LaunchShellClassification =
  | {
      status: "confident";
      family: ShellFamily;
      executable: string;
      depth: number;
      corroboratedByNuVersion: boolean;
    }
  | {
      status: "inconclusive";
      reason:
        | "missing-ancestor"
        | "pid-cycle"
        | "pid-reuse-anomaly"
        | "depth-limit"
        | "collector-error"
        | "opaque-or-unsupported-boundary";
      detail?: string;
    };

const SUPPORTED_SHELLS = new Map<string, ShellFamily>([
  ["bash", "bash"],
  ["nu", "nushell"],
  ["pwsh", "powershell"],
  ["powershell", "powershell"],
  ["zsh", "zsh"],
  ["fish", "fish"],
]);

function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function normalizeExecutableName(
  value: string,
  platform: "windows" | "posix",
  stripLeadingDash = false,
): string {
  let name = basename(value.trim());
  if (stripLeadingDash && name.startsWith("-")) {
    name = name.slice(1);
  }
  if (platform === "windows") {
    name = name.toLowerCase();
    if (name.endsWith(".exe")) {
      name = name.slice(0, -4);
    }
  }
  return name;
}

function tokenizeCommandLine(commandLine: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (const character of commandLine) {
    if (quote) {
      if (character === quote) {
        quote = null;
      } else {
        current += character;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (/\s/.test(character)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += character;
  }

  if (current) {
    tokens.push(current);
  }
  return tokens;
}

function argvFor(row: ProcessAncestorRow): string[] {
  if (row.argv) {
    return row.argv;
  }
  if (row.commandLine) {
    return tokenizeCommandLine(row.commandLine);
  }
  return [];
}

function identityCandidates(
  row: ProcessAncestorRow,
  platform: "windows" | "posix",
): string[] {
  const candidates: string[] = [];
  if (row.executablePath) {
    candidates.push(normalizeExecutableName(row.executablePath, platform));
  }
  if (row.name) {
    candidates.push(normalizeExecutableName(row.name, platform, true));
  }
  return [...new Set(candidates.filter(Boolean))];
}

function isLegacyWindowsWslBash(executablePath: string): boolean {
  const parts = executablePath
    .split("/")
    .filter(Boolean)
    .map((part) => part.toLowerCase());
  return (
    parts.at(-1) === "bash.exe" &&
    parts.some(
      (part, index) => part === "windows" && parts[index + 1] === "system32",
    )
  );
}

function shellIdentity(
  row: ProcessAncestorRow,
  platform: "windows" | "posix",
): { family: ShellFamily; executable: string } | null {
  for (const candidate of identityCandidates(row, platform)) {
    const family = SUPPORTED_SHELLS.get(candidate);
    if (!family) {
      continue;
    }

    if (
      platform === "windows" &&
      family === "bash" &&
      row.executablePath &&
      isLegacyWindowsWslBash(row.executablePath)
    ) {
      return null;
    }

    return { family, executable: candidate };
  }
  return null;
}

function exactOption(args: string[], options: string[]): boolean {
  const normalizedOptions = new Set(
    options.map((option) => option.toLowerCase()),
  );
  return args.some((arg) => normalizedOptions.has(arg.toLowerCase()));
}

function powerShellSwitch(arg: string): string | null {
  const match = /^[-/](.+)$/.exec(arg);
  return match?.[1] ? match[1].toLowerCase() : null;
}

function isPowerShellCommandWrapper(args: string[]): boolean {
  const switches = args
    .map(powerShellSwitch)
    .filter((option): option is string => option !== null);
  if (switches.includes("noexit") || switches.includes("interactive")) {
    return false;
  }

  const commandSwitches = new Set([
    "command",
    "c",
    "encodedcommand",
    "commandwithargs",
    "cwa",
  ]);
  const fileSwitches = new Set(["file", "f"]);
  if (
    switches.some((option) => commandSwitches.has(option)) ||
    switches.some((option) => fileSwitches.has(option)) ||
    switches.includes("noninteractive")
  ) {
    return true;
  }

  return args.some(
    (arg) =>
      !arg.startsWith("-") && !arg.startsWith("/") && /\.ps1$/i.test(arg),
  );
}

function isShellCommandWrapper(
  shell: ShellFamily,
  row: ProcessAncestorRow,
): boolean {
  const args = argvFor(row).slice(1);
  if (args.length === 0) {
    return false;
  }

  if (shell === "powershell") {
    return isPowerShellCommandWrapper(args);
  }
  if (shell === "nushell") {
    return (
      exactOption(args, ["-c", "--commands"]) ||
      args.some((arg) => !arg.startsWith("-") && /\.nu$/i.test(arg))
    );
  }
  return (
    exactOption(args, ["-c", "--command"]) ||
    args.some(
      (arg) => !arg.startsWith("-") && /\.(?:sh|bash|zsh|fish)$/i.test(arg),
    )
  );
}

function isPackageManagerNode(
  row: ProcessAncestorRow,
  platform: "windows" | "posix",
): boolean {
  const identity = identityCandidates(row, platform);
  if (!identity.includes("node")) {
    return false;
  }
  const commandText = argvFor(row).slice(1).join(" ").toLowerCase();
  return /(?:^|[\\/])(?:npm|pnpm)(?:-cli)?\.(?:js|cjs|mjs)(?:\s|$)/.test(
    commandText,
  );
}

function isRecognizedTransparentShim(
  row: ProcessAncestorRow,
  platform: "windows" | "posix",
): boolean {
  const identities = identityCandidates(row, platform);
  const args = argvFor(row).slice(1);

  if (
    (identities.includes("sh") || identities.includes("dash")) &&
    exactOption(args, ["-c"])
  ) {
    return true;
  }

  if (
    identities.includes("cmd") &&
    args.some((arg) => arg.toLowerCase() === "/c")
  ) {
    return true;
  }

  if (identities.includes("npm") || identities.includes("pnpm")) {
    return true;
  }

  return isPackageManagerNode(row, platform);
}

function rowsByPid(
  rows: ProcessAncestorRow[],
): Map<number, ProcessAncestorRow> {
  return new Map(rows.map((row) => [row.pid, row]));
}

function isParentCreatedAfterChild(
  child: ProcessAncestorRow,
  parent: ProcessAncestorRow | undefined,
): boolean {
  return (
    child.createdAt !== undefined &&
    parent?.createdAt !== undefined &&
    parent.createdAt > child.createdAt
  );
}

export function classifyAncestorChain(
  rows: ProcessAncestorRow[],
  options: ClassifyAncestorOptions,
): LaunchShellClassification {
  const table = rowsByPid(rows);
  const seen = new Set<number>();
  let pid = options.startPid;

  for (let depth = 1; pid > 0 && depth <= 6; depth += 1) {
    if (seen.has(pid)) {
      return { status: "inconclusive", reason: "pid-cycle" };
    }
    seen.add(pid);

    const processRow = table.get(pid);
    if (!processRow) {
      return {
        status: "inconclusive",
        reason: "missing-ancestor",
        detail: String(pid),
      };
    }

    const parent = table.get(processRow.ppid);
    if (isParentCreatedAfterChild(processRow, parent)) {
      return { status: "inconclusive", reason: "pid-reuse-anomaly" };
    }

    const shell = shellIdentity(processRow, options.platform);
    if (shell) {
      if (!isShellCommandWrapper(shell.family, processRow)) {
        return {
          status: "confident",
          family: shell.family,
          executable: shell.executable,
          depth,
          corroboratedByNuVersion:
            shell.family === "nushell" && Boolean(options.env["NU_VERSION"]),
        };
      }
      pid = processRow.ppid;
      continue;
    }

    if (isRecognizedTransparentShim(processRow, options.platform)) {
      pid = processRow.ppid;
      continue;
    }

    return {
      status: "inconclusive",
      reason: "opaque-or-unsupported-boundary",
      detail: processRow.name ?? processRow.executablePath ?? String(pid),
    };
  }

  return { status: "inconclusive", reason: "depth-limit" };
}

export type ProcessCollectionResult =
  | { status: "ok"; rows: ProcessAncestorRow[] }
  | { status: "error"; reason: string };

export function parsePsSnapshot(output: string): ProcessAncestorRow[] {
  const rows: ProcessAncestorRow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!match) {
      continue;
    }
    const [, pidText, ppidText, comm, args] = match;
    rows.push({
      pid: Number(pidText),
      ppid: Number(ppidText),
      name: comm,
      commandLine: args || comm,
    });
  }
  return rows;
}

function parseWmiDate(value: unknown): number | undefined {
  if (typeof value !== "string" || !value) {
    return undefined;
  }

  const jsonDateMatch = /^\/Date\((\d+)\)\/$/.exec(value);
  if (jsonDateMatch?.[1]) {
    return Number(jsonDateMatch[1]);
  }

  const isoTime = Date.parse(value);
  if (Number.isFinite(isoTime)) {
    return isoTime;
  }

  const wmiMatch = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\./.exec(value);
  if (!wmiMatch) {
    return undefined;
  }
  const [, year, month, day, hour, minute, second] = wmiMatch;
  return Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
}

export function parseWindowsCimProcesses(
  processes: unknown,
): ProcessAncestorRow[] {
  if (!Array.isArray(processes)) {
    return [];
  }

  const rows: ProcessAncestorRow[] = [];
  for (const process of processes) {
    if (!process || typeof process !== "object") {
      continue;
    }
    const record = process as Record<string, unknown>;
    const pid = record["ProcessId"];
    const ppid = record["ParentProcessId"];
    if (typeof pid !== "number" || typeof ppid !== "number") {
      continue;
    }

    const row: ProcessAncestorRow = { pid, ppid };
    if (typeof record["Name"] === "string") {
      row.name = record["Name"];
    }
    if (typeof record["ExecutablePath"] === "string") {
      row.executablePath = record["ExecutablePath"];
    }
    if (typeof record["CommandLine"] === "string") {
      row.commandLine = record["CommandLine"];
    }
    const createdAt = parseWmiDate(record["CreationDate"]);
    if (createdAt !== undefined) {
      row.createdAt = createdAt;
    }
    rows.push(row);
  }
  return rows;
}

function parseProcStatus(status: string): {
  name?: string | undefined;
  ppid?: number | undefined;
} {
  const name = /^Name:\s*(.+)$/m.exec(status)?.[1]?.trim();
  const ppidText = /^PPid:\s*(\d+)$/m.exec(status)?.[1];
  return {
    name,
    ppid: ppidText === undefined ? undefined : Number(ppidText),
  };
}

function parseProcCmdline(cmdline: Buffer): string[] | undefined {
  const argv = cmdline
    .toString("utf8")
    .split("\0")
    .filter((part) => part.length > 0);
  return argv.length > 0 ? argv : undefined;
}

export async function collectLinuxProcfsRows(options: {
  startPid: number;
  procRoot?: string | undefined;
  maxDepth?: number | undefined;
}): Promise<ProcessCollectionResult> {
  const procRoot = options.procRoot ?? "/proc";
  const maxDepth = options.maxDepth ?? 6;
  const rows: ProcessAncestorRow[] = [];
  let pid = options.startPid;
  const seen = new Set<number>();

  for (let depth = 1; pid > 0 && depth <= maxDepth; depth += 1) {
    if (seen.has(pid)) {
      break;
    }
    seen.add(pid);

    try {
      const processRoot = join(procRoot, String(pid));
      const statusText = await readFile(join(processRoot, "status"), "utf8");
      const status = parseProcStatus(statusText);
      if (status.ppid === undefined) {
        return { status: "error", reason: "procfs-status-missing-ppid" };
      }

      const row: ProcessAncestorRow = {
        pid,
        ppid: status.ppid,
        name: status.name,
      };

      const executablePath = await readlink(join(processRoot, "exe")).catch(
        () => undefined,
      );
      if (executablePath !== undefined) {
        row.executablePath = executablePath;
      }

      const cmdline = await readFile(join(processRoot, "cmdline")).catch(
        () => undefined,
      );
      if (cmdline !== undefined) {
        const argv = parseProcCmdline(cmdline);
        if (argv) {
          row.argv = argv;
        }
      }

      const processStat = await stat(processRoot).catch(() => undefined);
      if (processStat && processStat.birthtimeMs > 0) {
        row.createdAt = processStat.birthtimeMs;
      }

      rows.push(row);
      if (row.ppid <= 1) {
        break;
      }
      pid = row.ppid;
    } catch {
      return { status: "error", reason: "procfs-unreadable" };
    }
  }

  return { status: "ok", rows };
}

export interface LaunchShellDetectorDependencies {
  collectProcesses: () => Promise<ProcessCollectionResult>;
  startPid: number;
  env: NodeJS.ProcessEnv;
  platform: "windows" | "posix";
}

export function createLaunchShellDetector(
  dependencies: LaunchShellDetectorDependencies,
): () => Promise<LaunchShellClassification> {
  let cached: Promise<LaunchShellClassification> | undefined;

  return () => {
    cached ??= dependencies
      .collectProcesses()
      .then((collection) => {
        if (collection.status === "error") {
          return {
            status: "inconclusive" as const,
            reason: "collector-error" as const,
            detail: collection.reason,
          };
        }
        return classifyAncestorChain(collection.rows, {
          startPid: dependencies.startPid,
          env: dependencies.env,
          platform: dependencies.platform,
        });
      })
      .catch(() => ({
        status: "inconclusive" as const,
        reason: "collector-error" as const,
        detail: "collection-exception",
      }));
    return cached;
  };
}

export type CollectorCommandResult =
  | { status: "ok"; stdout: string }
  | { status: "error"; reason: string };

export type CollectorCommandRunner = (
  file: string,
  args: string[],
  options: { timeoutMs: number; windowsHide?: boolean },
) => Promise<CollectorCommandResult>;

function defaultRunCommand(
  file: string,
  args: string[],
  options: { timeoutMs: number; windowsHide?: boolean },
): Promise<CollectorCommandResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        encoding: "utf8",
        timeout: options.timeoutMs,
        windowsHide: options.windowsHide,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error) {
          resolve({
            status: "error",
            reason: error.killed ? "timeout" : "command-failed",
          });
          return;
        }
        resolve({ status: "ok", stdout: String(stdout) });
      },
    );
  });
}

export interface ProcessCollectorDependencies {
  runCommand?: CollectorCommandRunner;
}

const WINDOWS_PROCESS_QUERY =
  "@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,CreationDate) | ConvertTo-Json -Compress -Depth 3";

export async function collectWindowsProcesses(
  dependencies: ProcessCollectorDependencies = {},
): Promise<ProcessCollectionResult> {
  const runCommand = dependencies.runCommand ?? defaultRunCommand;
  const result = await runCommand(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PROCESS_QUERY],
    { timeoutMs: 2_000, windowsHide: true },
  );
  if (result.status === "error") {
    return { status: "error", reason: result.reason };
  }

  try {
    const parsed: unknown = JSON.parse(result.stdout);
    const rows = parseWindowsCimProcesses(
      Array.isArray(parsed) ? parsed : [parsed],
    );
    if (rows.length === 0) {
      return { status: "error", reason: "malformed-process-rows" };
    }
    return { status: "ok", rows };
  } catch {
    return { status: "error", reason: "invalid-json" };
  }
}

const PS_ARGS = [
  "-A",
  "-w",
  "-o",
  "pid=",
  "-o",
  "ppid=",
  "-o",
  "comm=",
  "-o",
  "args=",
];

export async function collectPsProcesses(
  dependencies: ProcessCollectorDependencies = {},
): Promise<ProcessCollectionResult> {
  const runCommand = dependencies.runCommand ?? defaultRunCommand;
  const result = await runCommand("ps", PS_ARGS, { timeoutMs: 2_000 });
  if (result.status === "error") {
    return { status: "error", reason: result.reason };
  }

  const rows = parsePsSnapshot(result.stdout);
  if (rows.length === 0) {
    return { status: "error", reason: "malformed-process-rows" };
  }
  return { status: "ok", rows };
}

export interface PlatformProcessCollectorDependencies
  extends ProcessCollectorDependencies {
  platform?: NodeJS.Platform | undefined;
  startPid?: number | undefined;
  procRoot?: string | undefined;
}

export async function collectProcessesForPlatform(
  dependencies: PlatformProcessCollectorDependencies = {},
): Promise<ProcessCollectionResult> {
  const platform = dependencies.platform ?? process.platform;

  if (platform === "win32") {
    return collectWindowsProcesses(dependencies);
  }

  if (platform === "linux") {
    const procResult = await collectLinuxProcfsRows({
      startPid: dependencies.startPid ?? process.ppid,
      procRoot: dependencies.procRoot,
    });
    if (procResult.status === "ok") {
      return procResult;
    }
    return collectPsProcesses(dependencies);
  }

  if (platform === "darwin") {
    return collectPsProcesses(dependencies);
  }

  return { status: "error", reason: `unsupported-platform:${platform}` };
}

export interface PlatformLaunchShellDetectorOptions {
  platform?: NodeJS.Platform;
  startPid?: number;
  env?: NodeJS.ProcessEnv;
  collectProcesses?: () => Promise<ProcessCollectionResult>;
}

export function createPlatformLaunchShellDetector(
  options: PlatformLaunchShellDetectorOptions = {},
): () => Promise<LaunchShellClassification> {
  const platform = options.platform ?? process.platform;
  return createLaunchShellDetector({
    collectProcesses:
      options.collectProcesses ??
      (() => collectProcessesForPlatform({ platform })),
    startPid: options.startPid ?? process.ppid,
    env: options.env ?? process.env,
    platform: platform === "win32" ? "windows" : "posix",
  });
}
