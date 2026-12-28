import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type {
  ShellHistoryAdapter,
  ShellHistoryEntry,
  ShellHistoryIssue,
  ShellHistoryReadResult,
} from "./history-entries";

const META_BYTE = 0x83;
const EXTENDED_HEADER_PATTERN = /^: (-?\d+):(-?\d+);/;

export interface ZshHistoryAdapterDependencies {
  env?: NodeJS.ProcessEnv;
  homeDirectory?: string;
  readFile?: (path: string) => Promise<Buffer>;
}

export function resolveZshHistoryPath(
  env: NodeJS.ProcessEnv,
  homeDirectory: string,
): string {
  const configured = env["HISTFILE"];
  if (configured && configured.trim().length > 0) {
    return configured;
  }
  return join(homeDirectory, ".zsh_history");
}

function decodeMetafiedEntry(raw: string): string | null {
  const bytes = Buffer.allocUnsafe(raw.length);
  let writeIndex = 0;

  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    if (code === META_BYTE) {
      if (index + 1 >= raw.length) {
        return null;
      }
      bytes[writeIndex] = raw.charCodeAt(index + 1) ^ 0x20;
      writeIndex += 1;
      index += 1;
    } else {
      bytes[writeIndex] = code;
      writeIndex += 1;
    }
  }

  return bytes.subarray(0, writeIndex).toString("utf8");
}

export function parseZshHistoryBytes(
  bytes: Uint8Array,
): ShellHistoryReadResult {
  const lines = Buffer.from(bytes).toString("latin1").split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }

  const entries: ShellHistoryEntry[] = [];
  const issues: ShellHistoryIssue[] = [];
  let lineIndex = 0;

  while (lineIndex < lines.length) {
    const startLineIndex = lineIndex;
    let raw = (lines[lineIndex] ?? "").replace(/\r$/, "");
    lineIndex += 1;
    let incomplete = false;

    while (raw.endsWith("\\")) {
      raw = `${raw.slice(0, -1)}\n`;
      const continuation = lines[lineIndex];
      if (continuation === undefined) {
        incomplete = true;
        break;
      }
      raw += continuation.replace(/\r$/, "");
      lineIndex += 1;
    }

    if (incomplete) {
      issues.push({
        kind: "malformed-entry",
        message: `Incomplete zsh history entry at line ${startLineIndex + 1}`,
      });
      continue;
    }

    if (raw.endsWith(" ") && /\\ +$/.test(raw)) {
      raw = raw.slice(0, -1);
    }

    let commandSource = raw;
    if (raw.startsWith(":")) {
      const header = EXTENDED_HEADER_PATTERN.exec(raw);
      if (!header) {
        issues.push({
          kind: "malformed-entry",
          message: `Malformed zsh history entry at line ${startLineIndex + 1}`,
        });
        continue;
      }
      commandSource = raw.slice(header[0].length);
    } else if (raw.startsWith("\\:")) {
      commandSource = raw.slice(1);
    }

    const command = decodeMetafiedEntry(commandSource);
    if (command === null) {
      issues.push({
        kind: "malformed-entry",
        message: `Malformed zsh history entry at line ${startLineIndex + 1}`,
      });
      continue;
    }

    entries.push({ command, ordinal: entries.length + 1 });
  }

  return { status: "available", entries, issues };
}

export class ZshHistoryAdapter implements ShellHistoryAdapter {
  readonly family = "zsh" as const;

  constructor(
    private readonly dependencies: ZshHistoryAdapterDependencies = {},
  ) {}

  async readEntries(): Promise<ShellHistoryReadResult> {
    const env = this.dependencies.env ?? process.env;
    const homeDirectory = this.dependencies.homeDirectory ?? homedir();
    const reader = this.dependencies.readFile ?? readFile;
    const path = resolveZshHistoryPath(env, homeDirectory);

    try {
      return parseZshHistoryBytes(await reader(path));
    } catch {
      return {
        status: "unavailable",
        entries: [],
        issues: [
          {
            kind: "source-unavailable",
            message: `Zsh history is unavailable at ${path}`,
          },
        ],
      };
    }
  }
}
