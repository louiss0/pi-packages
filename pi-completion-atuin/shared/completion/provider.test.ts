import { describe, expect, it, vi } from "vitest";

import type { HistoryEntry, RankedCommand } from "../history/types";
import { DEFAULT_ATUIN_EXTENSION_SETTINGS } from "../settings";
import type { CompletionService } from "./service";
import {
  ATUIN_INLINE_COMPLETION_TRIGGER_CHARACTERS,
  AtuinInlineCompletionProvider,
  type CompletionItem,
  type CompletionProvider,
  type CompletionSuggestions,
  formatRankedCommandDescription,
  relativeAgeLabel,
} from "./provider";

const SIGNAL = new AbortController().signal;
const DEFAULTS = DEFAULT_ATUIN_EXTENSION_SETTINGS.completion;

function makeEntry(command: string): HistoryEntry {
  return {
    id: "r1",
    timestampNs: 1_700_000_000_000_000_000n,
    durationNs: 1n,
    exit: 0,
    command,
    cwd: "/work",
    session: "s",
    hostname: "host:u",
    author: "u",
  };
}

function ranked(
  command: string,
  overrides: Partial<RankedCommand> = {},
): RankedCommand {
  return {
    command,
    representative: makeEntry(command),
    runs: 2,
    lastTimestampNs: 1_700_000_000_000_000_000n,
    cwdRuns: 1,
    score: 42,
    ...overrides,
  };
}

function makeService(
  rankedCommands: RankedCommand[] = [],
  status: CompletionService["status"] = "ready",
): CompletionService {
  return {
    status,
    ignoredFilterModes: [],
    suggest: vi.fn(() => rankedCommands),
    close: vi.fn(),
  };
}

const BASE_SUGGESTIONS: CompletionSuggestions = {
  items: [{ value: "file.txt", label: "file.txt" }],
  prefix: "fi",
};

function makeBaseProvider(): CompletionProvider & {
  getSuggestions: ReturnType<typeof vi.fn>;
  applyCompletion: ReturnType<typeof vi.fn>;
} {
  return {
    getSuggestions: vi.fn(async () => BASE_SUGGESTIONS),
    applyCompletion: vi.fn(
      (
        lines: string[],
        cursorLine: number,
        cursorCol: number,
        item: CompletionItem,
      ) => ({
        lines: [
          ...lines.slice(0, cursorLine),
          `${lines[cursorLine]!.slice(0, cursorCol)}<${item.value}>${lines[cursorLine]!.slice(cursorCol)}`,
        ],
        cursorLine,
        cursorCol: cursorCol + item.value.length + 2,
      }),
    ),
    shouldTriggerFileCompletion: vi.fn(() => true),
  };
}

function makeProvider(
  service: CompletionService | undefined,
  settings = DEFAULTS,
  base = makeBaseProvider(),
) {
  const provider = new AtuinInlineCompletionProvider(base, {
    service,
    getSettings: () => settings,
    now: () => 1_700_000_000_000,
  });
  return { provider, base };
}

const OPTS = { signal: SIGNAL };

describe("AtuinInlineCompletionProvider", () => {
  it("declares ! as a trigger character", () => {
    const { provider } = makeProvider(makeService());
    expect(provider.triggerCharacters).toEqual(
      ATUIN_INLINE_COMPLETION_TRIGGER_CHARACTERS,
    );
    expect(provider.triggerCharacters).toContain("!");
  });

  it("delegates to the base provider outside shell-command context", async () => {
    const { provider, base } = makeProvider(
      makeService([ranked("git status")]),
    );
    const result = await provider.getSuggestions(["hello world"], 0, 11, OPTS);
    expect(result).toBe(BASE_SUGGESTIONS);
    expect(base.getSuggestions).toHaveBeenCalledOnce();
  });

  it("delegates when the service is missing or unavailable", async () => {
    for (const service of [undefined, makeService([], "unavailable")]) {
      const { provider, base } = makeProvider(service);
      const result = await provider.getSuggestions(["!git ch"], 0, 7, OPTS);
      expect(result).toBe(BASE_SUGGESTIONS);
      expect(base.getSuggestions).toHaveBeenCalled();
    }
  });

  it("delegates when inline completion is disabled", async () => {
    const { provider, base } = makeProvider(makeService(), {
      ...DEFAULTS,
      inlineCompletion: false,
    });
    const result = await provider.getSuggestions(["!git ch"], 0, 7, OPTS);
    expect(result).toBe(BASE_SUGGESTIONS);
    expect(base.getSuggestions).toHaveBeenCalledOnce();
  });

  it("returns no suggestions below the trigger threshold", async () => {
    const service = makeService([ranked("git status")]);
    const { provider, base } = makeProvider(service, {
      ...DEFAULTS,
      triggerAfterChars: 2,
    });
    // "!g" → typedCommand "g" (1 char) < 2.
    expect(await provider.getSuggestions(["!g"], 0, 2, OPTS)).toBeNull();
    // "!" alone and "!  " (empty command) also stay silent.
    expect(await provider.getSuggestions(["!"], 0, 1, OPTS)).toBeNull();
    expect(await provider.getSuggestions(["!  "], 0, 3, OPTS)).toBeNull();
    expect(base.getSuggestions).not.toHaveBeenCalled();
    expect(service.suggest).not.toHaveBeenCalled();
  });

  it("suggests ranked commands at the end of a shell command", async () => {
    const service = makeService([
      ranked("git checkout main"),
      ranked("git cherry-pick"),
    ]);
    const { provider, base } = makeProvider(service);
    const result = await provider.getSuggestions(["!git ch"], 0, 7, OPTS);
    expect(result).not.toBeNull();
    expect(result!.prefix).toBe("git ch");
    expect(result!.items.map((i) => i.value)).toEqual([
      "git checkout main",
      "git cherry-pick",
    ]);
    expect(base.getSuggestions).not.toHaveBeenCalled();
    expect(service.suggest).toHaveBeenCalledWith("git ch", {
      limit: DEFAULTS.maxInlineSuggestions,
      excludeAllFailed: DEFAULTS.excludeFailedInline,
    });
  });

  it("honours tunable settings per call", async () => {
    const service = makeService([ranked("git status")]);
    const { provider } = makeProvider(service, {
      ...DEFAULTS,
      triggerAfterChars: 4,
      maxInlineSuggestions: 3,
      excludeFailedInline: false,
    });
    // "git" is 3 chars < 4 → silent.
    expect(await provider.getSuggestions(["!git"], 0, 4, OPTS)).toBeNull();
    await provider.getSuggestions(["!git s"], 0, 6, OPTS);
    expect(service.suggest).toHaveBeenCalledWith("git s", {
      limit: 3,
      excludeAllFailed: false,
    });
  });

  it("returns null when the service finds no matches", async () => {
    const { provider } = makeProvider(makeService([]));
    expect(await provider.getSuggestions(["!git ch"], 0, 7, OPTS)).toBeNull();
  });

  it("does not fire mid-line", async () => {
    const { provider, base } = makeProvider(makeService([ranked("x")]));
    const result = await provider.getSuggestions(["!git ch now"], 0, 7, OPTS);
    expect(result).toBe(BASE_SUGGESTIONS);
    expect(base.getSuggestions).toHaveBeenCalledOnce();
  });
});

describe("AtuinInlineCompletionProvider.applyCompletion", () => {
  it("replaces the whole typed command preserving the ! prefix", () => {
    const { provider, base } = makeProvider(makeService());
    const result = provider.applyCompletion(
      ["!git ch"],
      0,
      7,
      { value: "git checkout main", label: "git checkout main" },
      "git ch",
    );
    expect(result).toEqual({
      lines: ["!git checkout main"],
      cursorLine: 0,
      cursorCol: "!git checkout main".length,
    });
    expect(base.applyCompletion).not.toHaveBeenCalled();
  });

  it("preserves !! and leading whitespace verbatim", () => {
    const { provider } = makeProvider(makeService());
    const result = provider.applyCompletion(
      ["  !! git ch"],
      0,
      11,
      { value: "git checkout main", label: "git checkout main" },
      "git ch",
    );
    expect(result.lines).toEqual(["  !! git checkout main"]);
    expect(result.cursorCol).toBe("  !! git checkout main".length);
  });

  it("collapses a multiline command buffer into the selected command", () => {
    const { provider } = makeProvider(makeService());
    const result = provider.applyCompletion(
      ["!git", "ch"],
      1,
      2,
      { value: "git checkout main", label: "git checkout main" },
      "git\nch",
    );
    expect(result).toEqual({
      lines: ["!git checkout main"],
      cursorLine: 0,
      cursorCol: "!git checkout main".length,
    });
  });

  it("delegates to the base provider outside shell-command context", () => {
    const { provider, base } = makeProvider(makeService());
    provider.applyCompletion(
      ["echo hi"],
      0,
      7,
      { value: "x", label: "x" },
      "hi",
    );
    expect(base.applyCompletion).toHaveBeenCalledOnce();
  });

  it("delegates when inline completion is disabled", () => {
    const { provider, base } = makeProvider(makeService(), {
      ...DEFAULTS,
      inlineCompletion: false,
    });
    provider.applyCompletion(
      ["!git ch"],
      0,
      7,
      { value: "git checkout main", label: "git checkout main" },
      "git ch",
    );
    expect(base.applyCompletion).toHaveBeenCalledOnce();
  });
});

describe("description formatting", () => {
  it("labels run counts and relative ages", () => {
    const nowNs = 1_700_000_000_000n * 1_000_000_000n;
    expect(relativeAgeLabel(nowNs, nowNs)).toBe("just now");
    expect(relativeAgeLabel(nowNs - 30n * 60n * 1_000_000_000n, nowNs)).toBe(
      "30m ago",
    );
    expect(relativeAgeLabel(nowNs - 5n * 3_600n * 1_000_000_000n, nowNs)).toBe(
      "5h ago",
    );
    expect(relativeAgeLabel(nowNs - 3n * 86_400n * 1_000_000_000n, nowNs)).toBe(
      "3d ago",
    );

    expect(
      formatRankedCommandDescription(
        ranked("git status", {
          runs: 7,
          lastTimestampNs: nowNs - 2n * 3_600n * 1_000_000_000n,
        }),
        nowNs,
      ),
    ).toBe("7 runs · 2h ago");
    expect(
      formatRankedCommandDescription(
        ranked("ls", { runs: 1, lastTimestampNs: nowNs }),
        nowNs,
      ),
    ).toBe("1 run · just now");
  });
});
