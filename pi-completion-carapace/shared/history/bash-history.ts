import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type {
  ShellHistoryAdapter,
  ShellHistoryEntry,
  ShellHistoryIssue,
  ShellHistoryReadResult,
} from "./history-entries";

export interface BashHistoryAdapterDependencies {
  env?: NodeJS.ProcessEnv;
  homeDirectory?: string;
  readFile?: (path: string) => Promise<Buffer>;
}

export function resolveBashHistoryPath(
  env: NodeJS.ProcessEnv,
  homeDirectory: string,
): string {
  const configured = env["HISTFILE"];
  if (configured && configured.trim().length > 0) {
    return configured;
  }
  return join(homeDirectory, ".bash_history");
}

type BashToken =
  | { type: "word"; value: string; line: number }
  | { type: "operator"; value: string; line: number }
  | { type: "newline"; line: number };

interface BashScan {
  tokens: BashToken[];
  quote: "'" | '"' | null;
  continuation: boolean;
  backtick: boolean;
}

function scanBashCommand(command: string): BashScan {
  const tokens: BashToken[] = [];
  let current = "";
  let tokenStarted = false;
  let quote: "'" | '"' | null = null;
  let continuation = false;
  let inBacktick = false;
  let line = 0;
  let tokenStartLine = 0;

  const endWord = () => {
    if (tokenStarted) {
      tokens.push({ type: "word", value: current, line: tokenStartLine });
    }
    current = "";
    tokenStarted = false;
  };
  const append = (value: string) => {
    if (!tokenStarted) {
      tokenStartLine = line;
    }
    current += value;
    tokenStarted = true;
  };

  let index = 0;
  while (index < command.length) {
    const character = command.charAt(index);

    if (inBacktick) {
      if (character === "\\" && index + 1 < command.length) {
        append("x");
        if (command.charAt(index + 1) === "\n") {
          line += 1;
        }
        index += 2;
        continue;
      }
      append(character);
      if (character === "`") {
        inBacktick = false;
      }
      if (character === "\n") {
        line += 1;
      }
      index += 1;
      continue;
    }

    if (quote === "'") {
      append(character);
      if (character === "'") {
        quote = null;
      }
      if (character === "\n") {
        line += 1;
      }
      index += 1;
      continue;
    }

    if (quote === '"') {
      if (character === "`") {
        inBacktick = true;
        append(character);
        index += 1;
        continue;
      }
      if (character === "\\" && index + 1 < command.length) {
        append("x");
        if (command.charAt(index + 1) === "\n") {
          line += 1;
        }
        index += 2;
        continue;
      }
      append(character);
      if (character === '"') {
        quote = null;
      }
      if (character === "\n") {
        line += 1;
      }
      index += 1;
      continue;
    }

    if (character === "`") {
      inBacktick = true;
      append(character);
      index += 1;
      continue;
    }

    if (character === "'" || character === '"') {
      quote = character;
      append(character);
      index += 1;
      continue;
    }

    if (character === "\\") {
      const next = command[index + 1];
      if (next === undefined) {
        continuation = true;
        index += 1;
      } else if (next === "\n") {
        line += 1;
        index += 2;
      } else {
        append("x");
        index += 2;
      }
      continue;
    }

    if (character === " " || character === "\t" || character === "\r") {
      endWord();
      index += 1;
      continue;
    }

    if (character === "\n") {
      endWord();
      tokens.push({ type: "newline", line });
      line += 1;
      index += 1;
      continue;
    }

    const threeCharacters = command.slice(index, index + 3);
    const twoCharacters = command.slice(index, index + 2);
    if (["<<-", "<<<", ";;&"].includes(threeCharacters)) {
      endWord();
      tokens.push({ type: "operator", value: threeCharacters, line });
      index += 3;
      continue;
    }
    if (["&&", "||", ";;", ";&", "<<", ">>"].includes(twoCharacters)) {
      endWord();
      tokens.push({ type: "operator", value: twoCharacters, line });
      index += 2;
      continue;
    }
    if ([";", "&", "|", "(", ")", "<", ">"].includes(character)) {
      endWord();
      tokens.push({ type: "operator", value: character, line });
      index += 1;
      continue;
    }
    if (
      (character === "{" || character === "}") &&
      !tokenStarted &&
      (index + 1 >= command.length || /[\s]/.test(command.charAt(index + 1)))
    ) {
      tokens.push({ type: "operator", value: character, line });
      index += 1;
      continue;
    }

    append(character);
    index += 1;
  }

  endWord();
  return { tokens, quote, continuation, backtick: inBacktick };
}

function maskHeredocBodies(
  command: string,
  scan: BashScan,
): { command: string; pending: boolean } {
  const declarations: Array<{
    value: string;
    stripTabs: boolean;
    line: number;
  }> = [];

  for (let index = 0; index < scan.tokens.length - 1; index += 1) {
    const operator = scan.tokens[index];
    const delimiter = scan.tokens[index + 1];
    if (!operator || !delimiter) {
      continue;
    }
    if (
      operator.type === "operator" &&
      (operator.value === "<<" || operator.value === "<<-") &&
      delimiter.type === "word"
    ) {
      const firstDeclaration = declarations[0];
      if (!firstDeclaration || operator.line === firstDeclaration.line) {
        declarations.push({
          value: delimiter.value.replace(/["']/g, ""),
          stripTabs: operator.value === "<<-",
          line: operator.line,
        });
      }
    }
  }

  if (declarations.length === 0) {
    return { command, pending: false };
  }

  const lines = command.split("\n");
  const maskedLines = [...lines];
  let searchFrom = 0;
  let pending = false;

  for (const declaration of declarations) {
    const bodyStart = Math.max(declaration.line + 1, searchFrom);
    let delimiterLine = -1;
    for (let lineIndex = bodyStart; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex] ?? "";
      const matches = declaration.stripTabs
        ? line.replace(/^\t+/, "") === declaration.value
        : line === declaration.value;
      if (matches) {
        delimiterLine = lineIndex;
        break;
      }
    }

    const lastBodyLine =
      delimiterLine === -1 ? lines.length - 1 : delimiterLine;
    for (let lineIndex = bodyStart; lineIndex <= lastBodyLine; lineIndex += 1) {
      maskedLines[lineIndex] = "";
    }

    if (delimiterLine === -1) {
      pending = true;
      break;
    }
    searchFrom = delimiterLine + 1;
  }

  return { command: maskedLines.join("\n"), pending };
}

function isBashCommandIncomplete(command: string): boolean {
  const initialScan = scanBashCommand(command);
  const heredocMask = maskHeredocBodies(command, initialScan);
  if (heredocMask.pending) {
    return true;
  }
  const scan =
    heredocMask.command === command
      ? initialScan
      : scanBashCommand(heredocMask.command);
  if (scan.quote || scan.continuation || scan.backtick) {
    return true;
  }

  const compoundClosers: Record<string, string> = {
    if: "fi",
    for: "done",
    select: "done",
    while: "done",
    until: "done",
    case: "esac",
  };
  const compoundStack: string[] = [];
  let groupDepth = 0;
  let braceDepth = 0;
  let atCommandStart = true;
  let lastOperator: string | null = null;

  for (const token of scan.tokens) {
    if (token.type === "newline") {
      atCommandStart = true;
      continue;
    }

    if (token.type === "operator") {
      if (token.value === "(") {
        groupDepth += 1;
      } else if (token.value === ")") {
        groupDepth = Math.max(0, groupDepth - 1);
      } else if (token.value === "{") {
        braceDepth += 1;
      } else if (token.value === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
      }

      if (
        [";", "&", "&&", "||", "|", ";;", ";&", ";;&"].includes(token.value)
      ) {
        atCommandStart = true;
      } else {
        atCommandStart = false;
      }
      lastOperator = token.value;
      continue;
    }

    if (atCommandStart) {
      const expectedCloser = compoundClosers[token.value];
      if (expectedCloser) {
        compoundStack.push(expectedCloser);
      } else if (compoundStack.at(-1) === token.value) {
        compoundStack.pop();
      } else if (["then", "do", "else", "elif"].includes(token.value)) {
        lastOperator = null;
        continue;
      }
    }

    atCommandStart = false;
    lastOperator = null;
  }

  return (
    compoundStack.length > 0 ||
    groupDepth > 0 ||
    braceDepth > 0 ||
    (lastOperator !== null &&
      ["|", "&&", "||", ">", ">>", "<", "<<", "<<-", "<<<"].includes(
        lastOperator,
      ))
  );
}

function isTimestampMarker(line: string): boolean {
  if (!/^#\d+$/.test(line)) {
    return false;
  }
  const value = Number(line.slice(1));
  return value >= 1_000_000_000 && value <= 9_999_999_999;
}

export function parseBashHistoryBytes(
  bytes: Uint8Array,
): ShellHistoryReadResult {
  const text = Buffer.from(bytes).toString("utf8");
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") {
    lines.pop();
  }

  const entries: ShellHistoryEntry[] = [];
  const issues: ShellHistoryIssue[] = [];
  let currentLines: string[] = [];
  let currentStartLine = 0;

  const flushCurrent = () => {
    if (currentLines.length === 0) {
      return;
    }
    const command = currentLines.join("\n");
    if (isBashCommandIncomplete(command)) {
      issues.push({
        kind: "malformed-entry",
        message: `Incomplete Bash history entry at line ${currentStartLine + 1}`,
      });
    } else {
      entries.push({ command, ordinal: entries.length + 1 });
    }
    currentLines = [];
  };

  lines.forEach((line, index) => {
    if (isTimestampMarker(line)) {
      flushCurrent();
      return;
    }

    if (currentLines.length === 0) {
      currentStartLine = index;
    }
    currentLines.push(line);
    if (!isBashCommandIncomplete(currentLines.join("\n"))) {
      flushCurrent();
    }
  });
  flushCurrent();

  return { status: "available", entries, issues };
}

export class BashHistoryAdapter implements ShellHistoryAdapter {
  readonly family = "bash" as const;

  constructor(
    private readonly dependencies: BashHistoryAdapterDependencies = {},
  ) {}

  async readEntries(): Promise<ShellHistoryReadResult> {
    const env = this.dependencies.env ?? process.env;
    const homeDirectory = this.dependencies.homeDirectory ?? homedir();
    const reader = this.dependencies.readFile ?? readFile;
    const path = resolveBashHistoryPath(env, homeDirectory);

    try {
      return parseBashHistoryBytes(await reader(path));
    } catch {
      return {
        status: "unavailable",
        entries: [],
        issues: [
          {
            kind: "source-unavailable",
            message: `Bash history is unavailable at ${path}`,
          },
        ],
      };
    }
  }
}
