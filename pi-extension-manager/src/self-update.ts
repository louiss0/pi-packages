import { spawn } from "node:child_process";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gt, gte, valid } from "semver";
import { appendHistory, stateDir } from "./state";

export const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
export const LATEST_VERSION_URL = "https://pi.dev/api/latest-version";
const FIRED_OUTCOME_GRACE_MS = 30 * 60 * 1000;

export interface PiLatestRelease {
  version: string;
  packageName?: string;
  note?: string;
}

export interface PiSelfUpdateState {
  lastCheckedAt?: string | undefined;
  fired?: { version: string; firedAt: string } | undefined;
}

export function piSelfUpdatePath(agentDir: string): string {
  return join(stateDir(agentDir), "pi-self-update.json");
}

export function piSelfUpdateLogPath(agentDir: string): string {
  return join(stateDir(agentDir), "pi-self-update.log");
}

export async function readPiSelfUpdateState(
  agentDir: string,
): Promise<PiSelfUpdateState> {
  try {
    return JSON.parse(
      await readFile(piSelfUpdatePath(agentDir), "utf8"),
    ) as PiSelfUpdateState;
  } catch {
    return {};
  }
}

export async function writePiSelfUpdateState(
  agentDir: string,
  state: PiSelfUpdateState,
): Promise<void> {
  await mkdir(stateDir(agentDir), { recursive: true });
  const clean = JSON.parse(JSON.stringify(state)) as PiSelfUpdateState;
  await writeFile(
    piSelfUpdatePath(agentDir),
    `${JSON.stringify(clean, null, 2)}\n`,
    "utf8",
  );
}

export function isNewerPiRelease(
  releaseVersion: string,
  currentVersion: string,
): boolean {
  if (!valid(releaseVersion) || !valid(currentVersion)) return false;
  return gt(releaseVersion, currentVersion);
}

export type PiSelfUpdateVerdict =
  | { kind: "up-to-date" }
  | { kind: "available"; version: string }
  | { kind: "migration"; version: string; packageName: string };

export function evaluatePiRelease(
  release: PiLatestRelease,
  currentVersion: string,
): PiSelfUpdateVerdict {
  const packageName = release.packageName?.trim() || PI_PACKAGE_NAME;
  if (packageName !== PI_PACKAGE_NAME) {
    return { kind: "migration", version: release.version, packageName };
  }
  if (isNewerPiRelease(release.version, currentVersion)) {
    return { kind: "available", version: release.version.trim() };
  }
  return { kind: "up-to-date" };
}

export type FiredOutcome = "applied" | "failed" | "pending";

export function evaluateFiredOutcome(
  fired: { version: string; firedAt: string },
  currentVersion: string,
  now = new Date(),
): FiredOutcome {
  if (
    valid(fired.version) &&
    valid(currentVersion) &&
    gte(currentVersion, fired.version)
  ) {
    return "applied";
  }
  const firedAt = Date.parse(fired.firedAt);
  if (!Number.isFinite(firedAt)) return "failed";
  return now.getTime() - firedAt >= FIRED_OUTCOME_GRACE_MS
    ? "failed"
    : "pending";
}

export function buildPiUpdateCommand(
  argv: readonly string[] = process.argv,
  execPath: string = process.execPath,
): { command: string; args: string[] } {
  const entrypoint = argv[1];
  if (entrypoint && /\.[cm]?js$/i.test(entrypoint)) {
    return { command: execPath, args: [entrypoint, "update"] };
  }
  return { command: execPath, args: ["update"] };
}

export async function fetchLatestPiRelease(
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<PiLatestRelease | undefined> {
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(LATEST_VERSION_URL, {
      headers: {
        "user-agent": "pi-extension-manager self-update check",
        accept: "application/json",
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    if (!response.ok) return undefined;
    const data = (await response.json()) as Record<string, unknown>;
    const version = data["version"];
    if (typeof version !== "string" || !version.trim()) return undefined;
    const rawPackageName = data["packageName"];
    const rawNote = data["note"];
    const packageName =
      typeof rawPackageName === "string" && rawPackageName.trim()
        ? rawPackageName.trim()
        : undefined;
    const note =
      typeof rawNote === "string" && rawNote.trim()
        ? rawNote.trim()
        : undefined;
    return {
      version: version.trim(),
      ...(packageName ? { packageName } : {}),
      ...(note ? { note } : {}),
    };
  } catch {
    return undefined;
  }
}

export function buildSelfUpdateLauncherContent(
  command: string,
  args: string[],
  logPath: string,
): string {
  const quote = (value: string) => `"${value}"`;
  const commandLine = [command, ...args].map(quote).join(" ");
  return `@echo off\r\n${commandLine} >> ${quote(logPath)} 2>&1\r\n`;
}

/**
 * Windows needs more than Node's detached flag: that leaves the child chain
 * attached to the spawning console, and closing the terminal kills it with
 * STATUS_CONTROL_C_EXIT. Routing through Start-Process gives the updater its
 * own hidden console, independent of the terminal that launched it.
 */
function spawnWindowsDetachedPiUpdate(
  command: string,
  args: string[],
  logPath: string,
  spawnImpl: typeof spawn,
): boolean {
  const launcherPath = join(dirname(logPath), "self-update-launcher.cmd");
  writeFileSync(
    launcherPath,
    buildSelfUpdateLauncherContent(command, args, logPath),
  );
  // EncodedCommand removes every quoting layer between Node and PowerShell.
  // Start-Process gives the updater its own hidden console, so closing the
  // user's terminal cannot reach it; the powershell middleman exits in
  // under a second and needs no detachment of its own.
  const psScript = `Start-Process -WindowStyle Hidden -FilePath '${launcherPath.replace(/'/g, "''")}'`;
  const encoded = Buffer.from(psScript, "utf16le").toString("base64");
  const child = spawnImpl(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { stdio: "ignore", windowsHide: true },
  );
  child.on("error", () => undefined);
  child.unref();
  return true;
}

export function spawnDetachedPiUpdate(
  logPath: string,
  spawnImpl: typeof spawn = spawn,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    const { command, args } = buildPiUpdateCommand();
    if (platform === "win32")
      return spawnWindowsDetachedPiUpdate(command, args, logPath, spawnImpl);
    const fd = openSync(logPath, "a");
    try {
      const child = spawnImpl(command, args, {
        detached: true,
        stdio: ["ignore", fd, fd],
        windowsHide: true,
      });
      child.on("error", () => undefined);
      child.unref();
      return true;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function isPiUpdateInFlight(
  state: PiSelfUpdateState,
  version: string,
  currentVersion: string,
  now = new Date(),
): boolean {
  if (!state.fired || state.fired.version !== version) return false;
  return evaluateFiredOutcome(state.fired, currentVersion, now) === "pending";
}

export async function startPiSelfUpdate(
  agentDir: string,
  version: string,
  options: { spawnImpl?: typeof spawn } = {},
): Promise<boolean> {
  const state = await readPiSelfUpdateState(agentDir);
  const fired = { version, firedAt: new Date().toISOString() };
  await writePiSelfUpdateState(agentDir, { ...state, fired });
  const spawned = spawnDetachedPiUpdate(
    piSelfUpdateLogPath(agentDir),
    options.spawnImpl,
  );
  await appendHistory(agentDir, {
    action: "self-update-started",
    outcome: spawned ? "info" : "failure",
    metadata: {
      version,
      spawned,
      log: piSelfUpdateLogPath(agentDir),
    },
  });
  return spawned;
}
