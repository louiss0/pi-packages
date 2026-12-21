import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getSetting,
  setSetting,
  type SettingDefinition,
  type SettingStorageOptions,
} from "@juanibiapina/pi-extension-settings";
import type { InstallScope } from "./core";

export const SETTINGS_EXTENSION_NAME = "pi-extension-manager";
const NO_OPERATOR_FILE = join(
  tmpdir(),
  "pi-extension-manager-no-operator-file",
);

export interface SettingsScopes {
  cwd: string;
  agentDir: string;
}

export type SharedScope = "global" | "project";

function storeOptions(
  scope: SharedScope,
  scopes: SettingsScopes,
): SettingStorageOptions {
  return scope === "global"
    ? { scope: "global", agentDir: scopes.agentDir }
    : { scope: "local", cwd: scopes.cwd, agentDir: NO_OPERATOR_FILE };
}

export function readSharedSetting(
  id: string,
  scope: SharedScope,
  scopes: SettingsScopes,
): string | undefined {
  try {
    return getSetting(
      SETTINGS_EXTENSION_NAME,
      id,
      undefined,
      storeOptions(scope, scopes),
    );
  } catch {
    return undefined;
  }
}

export function writeSharedSetting(
  id: string,
  value: string,
  scopes: SettingsScopes,
  scope: SharedScope = "global",
): void {
  if (scope === "global") {
    setSetting(SETTINGS_EXTENSION_NAME, id, value, {
      scope: "global",
      agentDir: scopes.agentDir,
    });
    return;
  }
  setSetting(SETTINGS_EXTENSION_NAME, id, value, {
    scope: "local",
    cwd: scopes.cwd,
  });
}

export function readSharedBoolean(
  id: string,
  scopes: SettingsScopes,
  defaultValue: boolean,
): boolean {
  const project = readSharedSetting(id, "project", scopes);
  const global = readSharedSetting(id, "global", scopes);
  const value = project ?? global;
  if (value === "true") return true;
  if (value === "false") return false;
  return defaultValue;
}

export interface ExtensionManagerPreferences {
  updateMonitorEnabled: boolean;
  updateMonitorFrequency: "daily";
  piSelfUpdateEnabled: boolean;
}

export function readPreferences(
  scopes: SettingsScopes,
): ExtensionManagerPreferences {
  return {
    updateMonitorEnabled: readSharedBoolean(
      "updateMonitorEnabled",
      scopes,
      true,
    ),
    updateMonitorFrequency: "daily",
    piSelfUpdateEnabled: readSharedBoolean("piSelfUpdateEnabled", scopes, true),
  };
}

export function writePiSelfUpdateEnabled(
  enabled: boolean,
  scopes: SettingsScopes,
  scope: SharedScope = "global",
): void {
  writeSharedSetting(
    "piSelfUpdateEnabled",
    enabled ? "true" : "false",
    scopes,
    scope,
  );
}

export function writeUpdateMonitorEnabled(
  enabled: boolean,
  scopes: SettingsScopes,
  scope: SharedScope = "global",
): void {
  writeSharedSetting(
    "updateMonitorEnabled",
    enabled ? "true" : "false",
    scopes,
    scope,
  );
}

export const SHARED_SETTING_DEFINITIONS: ReadonlyArray<SettingDefinition> = [
  {
    id: "updateMonitorEnabled",
    label: "Extension manager update monitor",
    description:
      "Check once per day and notify when managed packages have updates. Updates are never installed automatically.",
    defaultValue: "true",
    values: ["true", "false"],
  },
  {
    id: "piSelfUpdateEnabled",
    label: "Pi self-update",
    description:
      "Once per day, interactive sessions ask before applying a newer Pi release with pi update in the background. Same-package releases only; package migrations are never automated. Disable to never be asked.",
    defaultValue: "true",
    values: ["true", "false"],
  },
];

export interface HistoryEvent {
  at: string;
  action: string;
  outcome: "success" | "failure" | "info";
  source?: string;
  scope?: InstallScope;
  manager?: string;
  decision?: "approved" | "denied";
  breadth?: "exact" | "name";
  message?: string;
  metadata?: Record<string, string | number | boolean | undefined>;
}

export function stateDir(agentDir: string): string {
  return join(agentDir, "pi-extension-manager");
}

export function historyPath(agentDir: string): string {
  return join(stateDir(agentDir), "history.jsonl");
}

export async function appendHistory(
  agentDir: string,
  event: Omit<HistoryEvent, "at">,
): Promise<void> {
  await mkdir(stateDir(agentDir), { recursive: true });
  const clean = JSON.parse(
    JSON.stringify({ ...event, at: new Date().toISOString() }),
  ) as HistoryEvent;
  await appendFile(historyPath(agentDir), `${JSON.stringify(clean)}\n`, "utf8");
}

export async function readHistory(
  agentDir: string,
  limit = 50,
): Promise<HistoryEvent[]> {
  try {
    const text = await readFile(historyPath(agentDir), "utf8");
    return text
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as HistoryEvent)
      .slice(-limit)
      .reverse();
  } catch {
    return [];
  }
}

export interface UpdateMonitorState {
  lastCheckedAt?: string | undefined;
  updates?:
    | Array<{
        source: string;
        displayName: string;
        type: string;
        scope: string;
      }>
    | undefined;
}

export function updateMonitorPath(agentDir: string): string {
  return join(stateDir(agentDir), "update-monitor.json");
}

export async function readUpdateMonitorState(
  agentDir: string,
): Promise<UpdateMonitorState> {
  try {
    return JSON.parse(
      await readFile(updateMonitorPath(agentDir), "utf8"),
    ) as UpdateMonitorState;
  } catch {
    return {};
  }
}

export async function writeUpdateMonitorState(
  agentDir: string,
  state: UpdateMonitorState,
): Promise<void> {
  await mkdir(stateDir(agentDir), { recursive: true });
  await writeFile(
    updateMonitorPath(agentDir),
    `${JSON.stringify(state, null, 2)}\n`,
    "utf8",
  );
}

export function shouldRunDailyCheck(
  state: UpdateMonitorState,
  now = new Date(),
): boolean {
  if (!state.lastCheckedAt) return true;
  const last = Date.parse(state.lastCheckedAt);
  if (!Number.isFinite(last)) return true;
  return now.getTime() - last >= 24 * 60 * 60 * 1000;
}

export interface OldPluginDetection {
  packageInstalled: boolean;
  cacheExists: boolean;
  packagePath: string;
  cachePath: string;
}

export function detectOldPlugin(agentDir: string): OldPluginDetection {
  const packagePath = join(
    agentDir,
    "npm",
    "node_modules",
    "pi-extension-manager",
  );
  const cachePath = join(agentDir, ".extmgr-cache");
  return {
    packageInstalled: existsSync(packagePath),
    cacheExists: existsSync(cachePath),
    packagePath,
    cachePath,
  };
}

export function formatHistoryEvent(event: HistoryEvent): string {
  const parts = [event.at, event.outcome.toUpperCase(), event.action];
  if (event.source) parts.push(event.source);
  if (event.scope) parts.push(`(${event.scope})`);
  if (event.decision) parts.push(event.decision);
  if (event.breadth) parts.push(event.breadth);
  if (event.message) parts.push(`— ${event.message}`);
  return parts.join(" ");
}
