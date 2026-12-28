import { execFile } from "node:child_process";

import type {
  AutocompleteItem,
  AutocompleteProvider,
} from "@earendil-works/pi-tui";

import { extractBashCompletionContext } from "./bash-lexer";

export const CARAPACE_ARGUMENT_CACHE_TTL_MS = 5_000;
export const CARAPACE_EMPTY_CACHE_TTL_MS = 500;
export const CARAPACE_COMMAND_CATALOG_TTL_MS = 5 * 60 * 1_000;

export interface ExecCommandOptions {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  cwd?: string;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
  killed: boolean;
  truncated: boolean;
}

export type ExecCommand = (
  command: string,
  args: string[],
  options?: ExecCommandOptions,
) => Promise<ExecResult>;

export type PiExec = (
  command: string,
  args: string[],
  options?: { signal?: AbortSignal; cwd?: string },
) => Promise<ExecResult>;

export function createCarapaceExec(piExec: PiExec): ExecCommand {
  return (command, args, options) => {
    if (!options?.env) {
      if (options?.signal === undefined && options?.cwd === undefined) {
        return piExec(command, args);
      }
      return piExec(command, args, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      });
    }

    return new Promise((resolve) => {
      execFile(
        command,
        args,
        {
          encoding: "utf8",
          windowsHide: true,
          maxBuffer: 256 * 1024 * 1024,
          env: options.env,
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
        (error, stdout, stderr) => {
          if (error) {
            resolve({
              stdout,
              stderr,
              code: typeof error.code === "number" ? error.code : 1,
              killed: Boolean(error.killed) || error.name === "AbortError",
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
  };
}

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

function envFlag(value: string | undefined): boolean {
  return (
    value !== undefined &&
    value.length > 0 &&
    value !== "0" &&
    value.toLowerCase() !== "false"
  );
}

export function isCarapaceCaseInsensitive(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return envFlag(env["CARAPACE_MATCH"]) || envFlag(env["CASE_INSENSITIVE"]);
}

export function filterCarapaceCandidates(
  items: AutocompleteItem[],
  partial: string,
  env: NodeJS.ProcessEnv = process.env,
): AutocompleteItem[] {
  if (partial.length === 0) {
    return items;
  }

  const caseInsensitive = isCarapaceCaseInsensitive(env);
  const query = caseInsensitive ? partial.toLowerCase() : partial;

  return items.filter((item) => {
    const value = caseInsensitive ? item.value.toLowerCase() : item.value;
    const display = caseInsensitive ? item.label.toLowerCase() : item.label;
    return value.startsWith(query) || display.startsWith(query);
  });
}

const CACHE_ENV_KEYS = [
  "CARAPACE_MATCH",
  "CASE_INSENSITIVE",
  "CARAPACE_LENIENT",
  "CARAPACE_HIDDEN",
  "CARAPACE_BRIDGES",
  "CARAPACE_EXCLUDES",
  "CARAPACE_DESCRIPTION_LENGTH",
  "PATH",
  "HOME",
  "USERPROFILE",
] as const;

function normalizeCarapaceCommand(rawCommand: string): string {
  return rawCommand.replace(/\.exe$/i, "");
}

function buildCarapaceArguments(tokens: string[]): string[] {
  const rawCommand = tokens[0] ?? "";
  const command = normalizeCarapaceCommand(rawCommand);
  const words = [command, ...tokens.slice(1)];
  return [command, "nushell", ...words];
}

export function createCarapaceCacheKey(
  tokens: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const rawCommand = tokens[0] ?? "";
  const command = normalizeCarapaceCommand(rawCommand);
  const words = [command, ...tokens.slice(1)];
  const partial = words.at(-1) ?? "";
  const completedTokens = words.slice(1, -1);
  const boundary = Math.max(
    partial.lastIndexOf("/"),
    partial.lastIndexOf("\\"),
    partial.lastIndexOf("="),
  );
  const structuralPartial = boundary >= 0 ? partial.slice(0, boundary + 1) : "";

  return JSON.stringify({
    version: 1,
    command,
    completedTokens,
    structuralPartial,
    cwd,
    env: CACHE_ENV_KEYS.map((key) => [key, env[key] ?? ""]),
    platform: process.platform,
    node: process.version,
  });
}

export interface CarapaceCommandCatalogOptions {
  now?: () => number;
  commandTtlMs?: number;
  emptyTtlMs?: number;
}

export class CarapaceCommandCatalog {
  #items: AutocompleteItem[] | undefined;
  #fetchedAt = 0;
  #inFlight: Promise<AutocompleteItem[]> | undefined;

  constructor(
    private readonly exec: ExecCommand,
    private readonly options: CarapaceCommandCatalogOptions = {},
  ) {}

  #now(): number {
    return (this.options.now ?? Date.now)();
  }

  #isFresh(now: number): boolean {
    if (this.#items === undefined) {
      return false;
    }
    const ttl =
      this.#items.length === 0
        ? (this.options.emptyTtlMs ?? CARAPACE_EMPTY_CACHE_TTL_MS)
        : (this.options.commandTtlMs ?? CARAPACE_COMMAND_CATALOG_TTL_MS);
    return now - this.#fetchedAt < ttl;
  }

  getCached(): AutocompleteItem[] | undefined {
    if (this.#items === undefined) {
      this.prefetch();
      return undefined;
    }
    if (!this.#isFresh(this.#now())) {
      this.prefetch();
    }
    return this.#items;
  }

  refresh(): Promise<AutocompleteItem[]> {
    if (this.#items !== undefined && this.#isFresh(this.#now())) {
      return Promise.resolve(this.#items);
    }
    if (this.#inFlight) {
      return this.#inFlight;
    }
    return this.#startFetch();
  }

  load(): Promise<AutocompleteItem[]> {
    return this.refresh();
  }

  prefetch(): void {
    void this.refresh().catch(() => undefined);
  }

  #startFetch(): Promise<AutocompleteItem[]> {
    const promise = this.exec("carapace", ["_carapace", "nushell", ""]).then(
      (result) => parseCarapaceCandidates(result.stdout),
      () => [],
    );
    const tracked = promise.then((items) => {
      if (this.#inFlight === tracked) {
        this.#items = items;
        this.#fetchedAt = this.#now();
        this.#inFlight = undefined;
      }
      return items;
    });
    this.#inFlight = tracked;
    return tracked;
  }
}

export interface CarapaceArgumentCompleterOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  ttlMs?: number;
  emptyTtlMs?: number;
}

interface ArgumentCacheEntry {
  key: string;
  items: AutocompleteItem[];
  fetchedAt: number;
}

interface ArgumentInFlight {
  key: string;
  generation: number;
  controller: AbortController;
  promise: Promise<AutocompleteItem[] | null>;
}

export class CarapaceArgumentCompleter {
  #cache: ArgumentCacheEntry | undefined;
  #inFlight: ArgumentInFlight | undefined;
  #generation = 0;
  #activeKey: string | undefined;

  constructor(
    private readonly exec: ExecCommand,
    private readonly options: CarapaceArgumentCompleterOptions,
  ) {}

  #now(): number {
    return (this.options.now ?? Date.now)();
  }

  #env(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  #isFresh(entry: ArgumentCacheEntry, now: number): boolean {
    const ttl =
      entry.items.length === 0
        ? (this.options.emptyTtlMs ?? CARAPACE_EMPTY_CACHE_TTL_MS)
        : (this.options.ttlMs ?? CARAPACE_ARGUMENT_CACHE_TTL_MS);
    return now - entry.fetchedAt < ttl;
  }

  getCandidates(
    tokens: string[],
    request: { awaitFresh: boolean; signal?: AbortSignal },
  ): Promise<AutocompleteItem[] | null> {
    const key = createCarapaceCacheKey(tokens, this.options.cwd, this.#env());

    if (this.#activeKey !== key) {
      this.#activeKey = key;
      this.#generation += 1;
      if (this.#inFlight && this.#inFlight.key !== key) {
        this.#inFlight.controller.abort();
        this.#inFlight = undefined;
      }
      if (this.#cache && this.#cache.key !== key) {
        this.#cache = undefined;
      }
    }

    const now = this.#now();
    if (
      this.#cache &&
      this.#cache.key === key &&
      this.#isFresh(this.#cache, now)
    ) {
      return Promise.resolve(this.#cache.items);
    }

    if (this.#inFlight && this.#inFlight.key === key) {
      if (!request.awaitFresh) {
        return Promise.resolve(null);
      }
      return this.#withCallerSignal(this.#inFlight.promise, request.signal);
    }

    const promise = this.#startFetch(key, tokens);
    if (!request.awaitFresh) {
      void promise.catch(() => undefined);
      return Promise.resolve(null);
    }
    return this.#withCallerSignal(promise, request.signal);
  }

  prefetch(tokens: string[]): void {
    void this.getCandidates(tokens, { awaitFresh: false });
  }

  #startFetch(
    key: string,
    tokens: string[],
  ): Promise<AutocompleteItem[] | null> {
    const generation = this.#generation;
    const controller = new AbortController();
    const promise = (async () => {
      let items: AutocompleteItem[] = [];
      try {
        const result = await this.exec(
          "carapace",
          buildCarapaceArguments(tokens),
          {
            cwd: this.options.cwd,
            env: { ...this.#env(), CARAPACE_UNFILTERED: "1" },
            signal: controller.signal,
          },
        );
        items = parseCarapaceCandidates(result.stdout);
      } catch {
        items = [];
      }

      if (
        controller.signal.aborted ||
        this.#generation !== generation ||
        this.#activeKey !== key
      ) {
        return null;
      }

      this.#cache = {
        key,
        items,
        fetchedAt: this.#now(),
      };
      if (this.#inFlight?.generation === generation) {
        this.#inFlight = undefined;
      }
      return items;
    })();

    this.#inFlight = { key, generation, controller, promise };
    return promise;
  }

  #withCallerSignal(
    promise: Promise<AutocompleteItem[] | null>,
    signal: AbortSignal | undefined,
  ): Promise<AutocompleteItem[] | null> {
    if (!signal) {
      return promise;
    }
    if (signal.aborted) {
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      let settled = false;
      const onAbort = () => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          if (!settled) {
            settled = true;
            signal.removeEventListener("abort", onAbort);
            resolve(value);
          }
        },
        () => {
          if (!settled) {
            settled = true;
            signal.removeEventListener("abort", onAbort);
            resolve(null);
          }
        },
      );
    });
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

export interface BangCommandCompletionOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  argumentTtlMs?: number;
  emptyTtlMs?: number;
}

export class BangCommandCompletionProvider implements AutocompleteProvider {
  readonly triggerCharacters = ["!"];
  readonly #pathFallbackItems = new WeakSet<AutocompleteItem>();
  readonly #env: NodeJS.ProcessEnv;
  readonly #argumentCompleter: CarapaceArgumentCompleter | undefined;

  constructor(
    private readonly baseProvider: AutocompleteProvider,
    private readonly commandCatalog: CarapaceCommandCatalog,
    exec?: ExecCommand,
    options: BangCommandCompletionOptions = {},
  ) {
    this.#env = options.env ?? process.env;
    const cwd = options.cwd ?? process.cwd();
    this.#argumentCompleter = exec
      ? new CarapaceArgumentCompleter(exec, {
          cwd,
          ...(options.env === undefined ? {} : { env: options.env }),
          ...(options.now === undefined ? {} : { now: options.now }),
          ...(options.argumentTtlMs === undefined
            ? {}
            : { ttlMs: options.argumentTtlMs }),
          ...(options.emptyTtlMs === undefined
            ? {}
            : { emptyTtlMs: options.emptyTtlMs }),
        })
      : undefined;
  }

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
      const commands = options.force
        ? await this.commandCatalog.refresh()
        : this.commandCatalog.getCached();
      if (!commands) {
        return null;
      }
      const items = filterCarapaceCandidates(
        commands,
        context.currentWord,
        this.#env,
      );
      if (items.length > 0) {
        return { items, prefix: context.currentWord };
      }
      return options.force
        ? await this.#pathFallback(lines, cursorLine, cursorCol, options)
        : null;
    }

    if (!options.force) {
      if (context.currentWord.length === 0) {
        this.#argumentCompleter?.prefetch(context.tokens);
      }
      return null;
    }

    const candidates = this.#argumentCompleter
      ? await this.#argumentCompleter.getCandidates(context.tokens, {
          awaitFresh: true,
          signal: options.signal,
        })
      : [];
    if (candidates === null) {
      return null;
    }

    const items = filterCarapaceCandidates(
      candidates,
      context.currentWord,
      this.#env,
    );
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
    const result = {
      lines: nextLines,
      cursorLine,
      cursorCol: beforeWord.length + cursorOffset,
    };

    if (commandPosition) {
      this.#prefetchAfterCommand(
        result.lines,
        result.cursorLine,
        result.cursorCol,
      );
    }

    return result;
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

  #prefetchAfterCommand(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
  ): void {
    if (!this.#argumentCompleter) {
      return;
    }
    const context = extractBashCompletionContext(lines, cursorLine, cursorCol);
    if (
      !context ||
      context.isComment ||
      context.isRedirectionTarget ||
      context.tokens.length <= 1 ||
      context.currentWord.length > 0
    ) {
      return;
    }
    this.#argumentCompleter.prefetch(context.tokens);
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
