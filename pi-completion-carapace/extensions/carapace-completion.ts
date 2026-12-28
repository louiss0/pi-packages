import type {
  AutocompleteItem,
  AutocompleteProvider,
} from "@earendil-works/pi-tui";

import { extractBashCompletionContext } from "./bash-lexer";

export type ExecCommand = (
  command: string,
  args: string[],
) => Promise<{
  stdout: string;
  stderr: string;
  code: number;
  killed: boolean;
  truncated: boolean;
}>;

interface CarapaceCandidate {
  value?: unknown;
  display?: unknown;
  description?: unknown;
}

function parseCarapaceCandidates(stdout: string): AutocompleteItem[] {
  let candidates: unknown;
  try {
    candidates = JSON.parse(stdout);
  } catch {
    return [];
  }

  if (!Array.isArray(candidates)) {
    return [];
  }

  return candidates.flatMap((candidate: CarapaceCandidate) => {
    if (
      typeof candidate?.value !== "string" ||
      candidate.value === "ERR" ||
      candidate.value === "_"
    ) {
      return [];
    }

    const display =
      typeof candidate.display === "string" && candidate.display.length > 0
        ? candidate.display
        : candidate.value;
    const description =
      typeof candidate.description === "string" &&
      candidate.description.length > 0
        ? candidate.description
        : undefined;

    return [
      {
        value: candidate.value,
        label: display,
        ...(description ? { description } : {}),
      },
    ];
  });
}

export class CarapaceCommandCatalog {
  #commandsPromise: Promise<AutocompleteItem[]> | undefined;

  constructor(private readonly exec: ExecCommand) {}

  load(): Promise<AutocompleteItem[]> {
    this.#commandsPromise ??= this.exec("carapace", [
      "_carapace",
      "nushell",
      "",
    ]).then(
      (result) => parseCarapaceCandidates(result.stdout),
      () => [],
    );
    return this.#commandsPromise;
  }

  prefetch(): void {
    void this.load();
  }
}

function isShellPromptContext(
  lines: string[],
  cursorLine: number,
  cursorCol: number,
): boolean {
  if (
    !Number.isInteger(cursorLine) ||
    !Number.isInteger(cursorCol) ||
    cursorLine !== 0 ||
    lines.length !== 1 ||
    cursorCol < 0
  ) {
    return false;
  }

  const line = lines[0] ?? "";
  if (cursorCol > line.length) {
    return false;
  }

  const beforeCursor = line.slice(0, cursorCol);
  const firstNonWhitespace = beforeCursor.search(/\S/);
  return (
    firstNonWhitespace >= 0 && beforeCursor.charAt(firstNonWhitespace) === "!"
  );
}

export class BangCommandCompletionProvider implements AutocompleteProvider {
  readonly triggerCharacters = ["!"];
  readonly #pathFallbackItems = new WeakSet<AutocompleteItem>();

  constructor(
    private readonly baseProvider: AutocompleteProvider,
    private readonly commandCatalog: CarapaceCommandCatalog,
    private readonly exec?: ExecCommand,
  ) {}

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
    if (!isShellPromptContext(lines, cursorLine, cursorCol)) {
      return await this.baseProvider.getSuggestions(
        lines,
        cursorLine,
        cursorCol,
        options,
      );
    }

    const context = extractBashCompletionContext(lines, cursorLine, cursorCol);
    if (!context || context.isComment) {
      return null;
    }

    if (context.isRedirectionTarget) {
      return options.force
        ? await this.#pathFallback(lines, cursorLine, cursorCol, options)
        : null;
    }

    if (context.tokens.length === 1) {
      const commands = await this.commandCatalog.load();
      const items = commands.filter((item) =>
        item.value.startsWith(context.currentWord),
      );
      if (items.length > 0) {
        return { items, prefix: context.currentWord };
      }
      return options.force
        ? await this.#pathFallback(lines, cursorLine, cursorCol, options)
        : null;
    }

    if (!options.force) {
      return null;
    }

    const items = await this.#completeArguments(context.tokens);
    if (items.length > 0) {
      return { items, prefix: context.currentWord };
    }
    return this.#pathFallback(lines, cursorLine, cursorCol, options);
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): { lines: string[]; cursorLine: number; cursorCol: number } {
    if (this.#pathFallbackItems.has(item)) {
      return this.baseProvider.applyCompletion(
        lines,
        cursorLine,
        cursorCol,
        item,
        prefix,
      );
    }

    if (!isShellPromptContext(lines, cursorLine, cursorCol)) {
      return this.baseProvider.applyCompletion(
        lines,
        cursorLine,
        cursorCol,
        item,
        prefix,
      );
    }

    const context = extractBashCompletionContext(lines, cursorLine, cursorCol);
    if (!context) {
      return this.baseProvider.applyCompletion(
        lines,
        cursorLine,
        cursorCol,
        item,
        prefix,
      );
    }

    const currentLine = lines[cursorLine] || "";
    const beforeWord = currentLine.slice(0, context.replacementStart);
    const afterCursor = currentLine.slice(cursorCol);
    const commandPosition =
      context.tokens.length === 1 && !context.isRedirectionTarget;

    let insertion: string;
    let cursorOffset: number;
    if (commandPosition) {
      const hasStructuralWhitespaceAfterCursor = /^\s/.test(afterCursor);
      insertion = hasStructuralWhitespaceAfterCursor
        ? item.value
        : `${item.value} `;
      cursorOffset = item.value.length + 1;
    } else {
      insertion = item.value;
      cursorOffset = item.value.length;
    }

    const nextLines = [...lines];
    nextLines[cursorLine] = `${beforeWord}${insertion}${afterCursor}`;

    return {
      lines: nextLines,
      cursorLine,
      cursorCol: beforeWord.length + cursorOffset,
    };
  }

  shouldTriggerFileCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
  ): boolean {
    return (
      this.baseProvider.shouldTriggerFileCompletion?.(
        lines,
        cursorLine,
        cursorCol,
      ) ?? true
    );
  }

  async #completeArguments(tokens: string[]): Promise<AutocompleteItem[]> {
    if (!this.exec) {
      return [];
    }

    const rawCommand = tokens[0] ?? "";
    if (rawCommand.length === 0) {
      return [];
    }
    const command = rawCommand.replace(/\.exe$/i, "");
    const words = [command, ...tokens.slice(1)];

    try {
      const result = await this.exec("carapace", [
        command,
        "nushell",
        ...words,
      ]);
      return parseCarapaceCandidates(result.stdout);
    } catch {
      return [];
    }
  }

  async #pathFallback(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
    try {
      const suggestions = await this.baseProvider.getSuggestions(
        lines,
        cursorLine,
        cursorCol,
        options,
      );
      if (!suggestions || suggestions.items.length === 0) {
        return null;
      }
      for (const item of suggestions.items) {
        this.#pathFallbackItems.add(item);
      }
      return suggestions;
    } catch {
      return null;
    }
  }
}
