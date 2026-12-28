import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type {
  ShellHistoryAdapter,
  ShellHistoryEntry,
  ShellHistoryIssue,
  ShellHistoryReadResult,
} from "./history-entries";

const DEFAULT_FISH_SESSION = "fish";
const FISH_SESSION_PATTERN = /^[A-Za-z0-9_]+$/;

export interface FishHistoryAdapterDependencies {
  env?: NodeJS.ProcessEnv;
  homeDirectory?: string;
  readFile?: (path: string) => Promise<Buffer>;
}

export function resolveFishHistoryPath(
  env: NodeJS.ProcessEnv,
  homeDirectory: string,
): string | null {
  const configuredSession = env["fish_history"];
  if (configuredSession === "") {
    return null;
  }

  const session =
    configuredSession === undefined ||
    configuredSession === "default" ||
    !FISH_SESSION_PATTERN.test(configuredSession)
      ? DEFAULT_FISH_SESSION
      : configuredSession;
  const configuredDataHome = env["XDG_DATA_HOME"];
  const dataHome =
    configuredDataHome && configuredDataHome.trim().length > 0
      ? configuredDataHome
      : join(homeDirectory, ".local", "share");

  return join(dataHome, "fish", `${session}_history`);
}

function unescapeFishValue(value: string): string {
  let result = "";
  let index = 0;

  while (index < value.length) {
    const character = value.charAt(index);
    if (character !== "\\") {
      result += character;
      index += 1;
      continue;
    }

    const next = value.charAt(index + 1);
    if (next === "\\") {
      result += "\\";
      index += 2;
      continue;
    }
    if (next === "n") {
      result += "\n";
      index += 2;
      continue;
    }
    break;
  }

  return result;
}

function trimStartAsciiWhitespace(value: string): string {
  return value.replace(/^[ \t\v\f\r]+/, "");
}

function splitFishKeyValue(
  line: string,
): { key: string; value: string } | null {
  const separator = line.indexOf(":");
  if (separator === -1) {
    return null;
  }
  return {
    key: unescapeFishValue(line.slice(0, separator)),
    value: trimStartAsciiWhitespace(line.slice(separator + 1)),
  };
}

export function parseFishHistoryBytes(
  bytes: Uint8Array,
): ShellHistoryReadResult {
  const lines = Buffer.from(bytes)
    .toString("utf8")
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (lines.at(-1) === "") {
    lines.pop();
  }

  const entries: ShellHistoryEntry[] = [];
  const issues: ShellHistoryIssue[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    const lineNumber = index + 1;

    if (line.trim().length === 0) {
      index += 1;
      continue;
    }
    if (
      line.startsWith("%") ||
      line.startsWith("---") ||
      line.startsWith("...")
    ) {
      index += 1;
      continue;
    }

    if (line.startsWith("- cmd")) {
      const header = splitFishKeyValue(line);
      index += 1;
      while (index < lines.length && (lines[index] ?? "").startsWith(" ")) {
        index += 1;
      }

      if (!header || header.key.trim() !== "- cmd") {
        issues.push({
          kind: "malformed-entry",
          message: `Malformed fish history entry at line ${lineNumber}`,
        });
        continue;
      }

      entries.push({
        command: unescapeFishValue(header.value),
        ordinal: entries.length + 1,
      });
      continue;
    }

    issues.push({
      kind: "malformed-entry",
      message: `Malformed fish history entry at line ${lineNumber}`,
    });
    index += 1;
  }

  return { status: "available", entries, issues };
}

export class FishHistoryAdapter implements ShellHistoryAdapter {
  readonly family = "fish" as const;

  constructor(
    private readonly dependencies: FishHistoryAdapterDependencies = {},
  ) {}

  async readEntries(): Promise<ShellHistoryReadResult> {
    const env = this.dependencies.env ?? process.env;
    const homeDirectory = this.dependencies.homeDirectory ?? homedir();
    const reader = this.dependencies.readFile ?? readFile;
    const path = resolveFishHistoryPath(env, homeDirectory);

    if (path === null) {
      return {
        status: "unavailable",
        entries: [],
        issues: [
          {
            kind: "source-unavailable",
            message: "Fish history is disabled by fish_history",
          },
        ],
      };
    }

    try {
      return parseFishHistoryBytes(await reader(path));
    } catch {
      return {
        status: "unavailable",
        entries: [],
        issues: [
          {
            kind: "source-unavailable",
            message: `Fish history is unavailable at ${path}`,
          },
        ],
      };
    }
  }
}
