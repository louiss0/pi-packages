import type {
  AutocompleteItem,
  AutocompleteProvider,
} from "@earendil-works/pi-tui";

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

export class BangCommandCompletionProvider implements AutocompleteProvider {
  readonly triggerCharacters = ["!"];

  constructor(
    private readonly baseProvider: AutocompleteProvider,
    private readonly commandCatalog: CarapaceCommandCatalog,
  ) {}

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
    const context = this.#getFirstWordContext(lines, cursorLine, cursorCol);
    if (context.kind === "outside-shell-context") {
      return await this.baseProvider.getSuggestions(
        lines,
        cursorLine,
        cursorCol,
        options,
      );
    }
    if (context.kind === "after-first-word") {
      return null;
    }

    const commands = await this.commandCatalog.load();
    const items = commands.filter((item) =>
      item.value.startsWith(context.prefix),
    );
    if (items.length === 0) {
      return null;
    }

    return { items, prefix: context.prefix };
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): { lines: string[]; cursorLine: number; cursorCol: number } {
    const context = this.#getFirstWordContext(lines, cursorLine, cursorCol);
    if (context.kind !== "first-word") {
      return this.baseProvider.applyCompletion(
        lines,
        cursorLine,
        cursorCol,
        item,
        prefix,
      );
    }

    const currentLine = lines[cursorLine] || "";
    const beforePrefix = currentLine.slice(0, cursorCol - prefix.length);
    const afterCursor = currentLine.slice(cursorCol);
    const hasStructuralWhitespaceAfterCursor = /^\s/.test(afterCursor);
    const insertion = hasStructuralWhitespaceAfterCursor
      ? item.value
      : `${item.value} `;
    const nextLines = [...lines];
    nextLines[cursorLine] = `${beforePrefix}${insertion}${afterCursor}`;

    return {
      lines: nextLines,
      cursorLine,
      cursorCol: beforePrefix.length + item.value.length + 1,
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

  #getFirstWordContext(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
  ):
    | { kind: "outside-shell-context" }
    | { kind: "after-first-word" }
    | { kind: "first-word"; prefix: string } {
    if (cursorLine !== 0) {
      return { kind: "outside-shell-context" };
    }

    const beforeCursor = (lines[cursorLine] || "").slice(0, cursorCol);
    const firstNonWhitespace = beforeCursor.search(/\S/);
    if (firstNonWhitespace < 0 || beforeCursor[firstNonWhitespace] !== "!") {
      return { kind: "outside-shell-context" };
    }

    const bangCount = beforeCursor[firstNonWhitespace + 1] === "!" ? 2 : 1;
    const commandText = beforeCursor.slice(firstNonWhitespace + bangCount);
    if (/\s/.test(commandText)) {
      return { kind: "after-first-word" };
    }

    return { kind: "first-word", prefix: commandText };
  }
}
