import { spawnSync } from "node:child_process";

import {
  createLocalBashOperations,
  type BashOperations,
} from "@earendil-works/pi-coding-agent";
import { getSetting } from "@juanibiapina/pi-extension-settings";

export type ShellFamily = "bash" | "nushell" | "powershell" | "zsh" | "fish";
export type ShellProfileSetting = "auto" | ShellFamily;

export type ShellExecutionPlan =
  | { kind: "bash-operations"; operations: BashOperations }
  | { kind: "argv"; executable: string; commandFlag: "-c" | "-Command" };

export type ShellExecutionResolution =
  | {
      status: "ready";
      family: ShellFamily;
      execution: ShellExecutionPlan;
    }
  | {
      status: "unavailable";
      family: ShellFamily;
      reason: "executable-unavailable";
      detail: string;
    };

export interface ShellExecutionDependencies {
  createBashOperations: () => BashOperations;
  findExecutableOnPath: (executable: string) => string | null;
}

function defaultFindExecutableOnPath(executable: string): string | null {
  const command = process.platform === "win32" ? "where" : "which";
  const result = spawnSync(command, [executable], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
  });

  if (result.error || result.status !== 0) {
    return null;
  }

  return result.stdout.trim().split(/\r?\n/)[0] || null;
}

function defaultDependencies(): ShellExecutionDependencies {
  return {
    createBashOperations: () => createLocalBashOperations(),
    findExecutableOnPath: defaultFindExecutableOnPath,
  };
}

function executableCandidates(family: Exclude<ShellFamily, "bash">): string[] {
  if (family === "powershell") {
    return ["pwsh", "powershell"];
  }
  if (family === "nushell") {
    return ["nu"];
  }
  return [family];
}

export function resolveShellExecution(
  family: ShellFamily,
  dependencies: ShellExecutionDependencies = defaultDependencies(),
): ShellExecutionResolution {
  if (family === "bash") {
    try {
      return {
        status: "ready",
        family,
        execution: {
          kind: "bash-operations",
          operations: dependencies.createBashOperations(),
        },
      };
    } catch {
      return {
        status: "unavailable",
        family,
        reason: "executable-unavailable",
        detail: family,
      };
    }
  }

  const candidates = executableCandidates(family);
  for (const candidate of candidates) {
    const executable = dependencies.findExecutableOnPath(candidate);
    if (executable) {
      return {
        status: "ready",
        family,
        execution: {
          kind: "argv",
          executable,
          commandFlag: family === "powershell" ? "-Command" : "-c",
        },
      };
    }
  }

  return {
    status: "unavailable",
    family,
    reason: "executable-unavailable",
    detail: candidates.join(" or "),
  };
}

export type ShellProfileSelection =
  | {
      status: "selected";
      source: "explicit" | "auto";
      family: ShellFamily;
    }
  | {
      status: "unavailable";
      source: "auto";
      reason: "detection-inconclusive";
      detail?: string;
    };

export interface ShellProfileSelectionDependencies {
  detectLaunchShell: () => Promise<
    | {
        status: "confident";
        family: ShellFamily;
      }
    | {
        status: "inconclusive";
        reason: string;
        detail?: string;
      }
  >;
}

export async function selectShellProfile(
  setting: ShellProfileSetting,
  dependencies: ShellProfileSelectionDependencies,
): Promise<ShellProfileSelection> {
  if (setting !== "auto") {
    return { status: "selected", source: "explicit", family: setting };
  }

  try {
    const detection = await dependencies.detectLaunchShell();
    if (detection.status === "confident") {
      return { status: "selected", source: "auto", family: detection.family };
    }

    return {
      status: "unavailable",
      source: "auto",
      reason: "detection-inconclusive",
      detail: detection.detail ?? detection.reason,
    };
  } catch {
    return {
      status: "unavailable",
      source: "auto",
      reason: "detection-inconclusive",
      detail: "detection-exception",
    };
  }
}

export type ShellProfileResolution =
  | {
      status: "ready";
      source: "explicit" | "auto";
      family: ShellFamily;
      execution: ShellExecutionPlan;
    }
  | {
      status: "unavailable";
      source: "explicit" | "auto";
      family?: ShellFamily;
      reason: "detection-inconclusive" | "executable-unavailable";
      detail?: string;
    };

export interface ShellProfileResolutionDependencies
  extends ShellProfileSelectionDependencies {
  execution?: ShellExecutionDependencies;
}

export async function resolveShellProfile(
  setting: ShellProfileSetting,
  dependencies: ShellProfileResolutionDependencies,
): Promise<ShellProfileResolution> {
  const selection = await selectShellProfile(setting, dependencies);
  if (selection.status === "unavailable") {
    return selection;
  }

  const execution = resolveShellExecution(
    selection.family,
    dependencies.execution,
  );
  if (execution.status === "unavailable") {
    return {
      status: "unavailable",
      source: selection.source,
      family: selection.family,
      reason: execution.reason,
      detail: execution.detail,
    };
  }

  return {
    status: "ready",
    source: selection.source,
    family: selection.family,
    execution: execution.execution,
  };
}

export const SHELL_PROFILE_VALUES = [
  "auto",
  "bash",
  "nushell",
  "powershell",
  "zsh",
  "fish",
] as const satisfies readonly ShellProfileSetting[];

export type ReadExtensionSetting = (
  extensionName: string,
  settingId: string,
  defaultValue: string,
) => string;

export function getConfiguredShellProfile(
  readSetting: ReadExtensionSetting = getSetting,
): ShellProfileSetting {
  const value = readSetting("pi-completion-carapace", "shellProfile", "auto");
  return SHELL_PROFILE_VALUES.includes(value as ShellProfileSetting)
    ? (value as ShellProfileSetting)
    : "auto";
}
