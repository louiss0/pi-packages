import { spawn, spawnSync } from "node:child_process";

import type {
  AutocompleteItem,
  AutocompleteProvider,
} from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";

import {
  BangCommandCompletionProvider,
  CARAPACE_ARGUMENT_CACHE_TTL_MS,
  CARAPACE_COMMAND_CATALOG_TTL_MS,
  CARAPACE_EMPTY_CACHE_TTL_MS,
  CarapaceCommandCatalog,
  createCarapaceCacheKey,
  filterCarapaceCandidates,
} from "./carapace-completion";

function createBaseProvider(): AutocompleteProvider {
  return {
    getSuggestions: vi.fn(async () => null),
    applyCompletion: vi.fn((lines, cursorLine, cursorCol) => ({
      lines,
      cursorLine,
      cursorCol,
    })),
    shouldTriggerFileCompletion: vi.fn(() => true),
  };
}

function createExec(stdout: string) {
  return vi.fn(async () => ({
    stdout,
    stderr: "",
    code: 0,
    killed: false,
    truncated: false,
  }));
}

function suggestionsOptions() {
  return { signal: new AbortController().signal };
}

describe("BangCommandCompletionProvider", () => {
  it("shows Carapace command completions immediately after a bare bang", async () => {
    const exec = createExec(
      JSON.stringify([
        {
          value: "git",
          display: "git",
          description: "the stupid content tracker",
        },
      ]),
    );
    const catalog = new CarapaceCommandCatalog(exec);
    await catalog.load();
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      catalog,
    );

    const suggestions = await provider.getSuggestions(
      ["!"],
      0,
      1,
      suggestionsOptions(),
    );

    expect(exec).toHaveBeenCalledWith("carapace", ["_carapace", "nushell", ""]);
    expect(suggestions?.prefix).toBe("");
    expect(suggestions?.items).toEqual([
      {
        value: "git",
        label: "git",
        description: "the stupid content tracker",
      },
    ]);
  });

  it("filters the prefetched command list locally as the first word grows", async () => {
    const exec = createExec(
      JSON.stringify([
        { value: "git", display: "git" },
        { value: "gh", display: "gh" },
        { value: "nu", display: "nu" },
      ]),
    );
    const catalog = new CarapaceCommandCatalog(exec);
    await catalog.load();
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      catalog,
    );

    const first = await provider.getSuggestions(
      ["!g"],
      0,
      2,
      suggestionsOptions(),
    );
    const second = await provider.getSuggestions(
      ["!gi"],
      0,
      3,
      suggestionsOptions(),
    );

    expect(first?.prefix).toBe("g");
    expect(first?.items.map((item) => item.value)).toEqual(["git", "gh"]);
    expect(second?.prefix).toBe("gi");
    expect(second?.items.map((item) => item.value)).toEqual(["git"]);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("supports double-bang prompts and leading whitespace", async () => {
    const exec = createExec(JSON.stringify([{ value: "git", display: "git" }]));
    const catalog = new CarapaceCommandCatalog(exec);
    await catalog.load();
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      catalog,
    );

    const suggestions = await provider.getSuggestions(
      ["  !!gi"],
      0,
      6,
      suggestionsOptions(),
    );

    expect(suggestions?.prefix).toBe("gi");
    expect(suggestions?.items.map((item) => item.value)).toEqual(["git"]);
  });

  it("removes Carapace pseudo-candidates", async () => {
    const exec = createExec(
      JSON.stringify([
        { value: "ERR", display: "ERR" },
        { value: "_", display: "_" },
        { value: "git", display: "git" },
      ]),
    );
    const catalog = new CarapaceCommandCatalog(exec);
    await catalog.load();
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      catalog,
    );

    const suggestions = await provider.getSuggestions(
      ["!"],
      0,
      1,
      suggestionsOptions(),
    );

    expect(suggestions?.items.map((item) => item.value)).toEqual(["git"]);
  });

  it("delegates prompts outside shell context to the base provider", async () => {
    const exec = createExec(JSON.stringify([{ value: "git", display: "git" }]));
    const baseProvider = createBaseProvider();
    const provider = new BangCommandCompletionProvider(
      baseProvider,
      new CarapaceCommandCatalog(exec),
    );

    await provider.getSuggestions(["gi"], 0, 2, suggestionsOptions());
    await provider.getSuggestions(["!git", "gi"], 1, 2, suggestionsOptions());

    expect(baseProvider.getSuggestions).toHaveBeenCalledTimes(2);
    expect(exec).not.toHaveBeenCalled();
  });

  it("does not complete the first word after it has ended", async () => {
    const exec = createExec(JSON.stringify([{ value: "git", display: "git" }]));
    const baseProvider = createBaseProvider();
    const provider = new BangCommandCompletionProvider(
      baseProvider,
      new CarapaceCommandCatalog(exec),
    );

    const suggestions = await provider.getSuggestions(
      ["!git "],
      0,
      5,
      suggestionsOptions(),
    );

    expect(suggestions).toBeNull();
    expect(baseProvider.getSuggestions).not.toHaveBeenCalled();
  });

  it("inserts an accepted command with a structural trailing space", () => {
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      new CarapaceCommandCatalog(createExec("[]")),
    );
    const item: AutocompleteItem = { value: "git", label: "git" };

    const result = provider.applyCompletion(["!gi"], 0, 3, item, "gi");

    expect(result).toEqual({
      lines: ["!git "],
      cursorLine: 0,
      cursorCol: 5,
    });
  });

  it("does not duplicate whitespace already after the cursor", () => {
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      new CarapaceCommandCatalog(createExec("[]")),
    );
    const item: AutocompleteItem = { value: "git", label: "git" };

    const result = provider.applyCompletion(
      ["!gi --verbose"],
      0,
      3,
      item,
      "gi",
    );

    expect(result.lines).toEqual(["!git --verbose"]);
    expect(result.cursorCol).toBe(5);
  });
  it("delegates insertion outside shell context to the base provider", () => {
    const baseProvider = createBaseProvider();
    const provider = new BangCommandCompletionProvider(
      baseProvider,
      new CarapaceCommandCatalog(createExec("[]")),
    );
    const item: AutocompleteItem = {
      value: "src/index.ts",
      label: "src/index.ts",
    };

    provider.applyCompletion(["src/ind"], 0, 7, item, "src/ind");

    expect(baseProvider.applyCompletion).toHaveBeenCalledWith(
      ["src/ind"],
      0,
      7,
      item,
      "src/ind",
    );
  });

  it("delegates explicit file-completion gating to the base provider", () => {
    const baseProvider = createBaseProvider();
    const provider = new BangCommandCompletionProvider(
      baseProvider,
      new CarapaceCommandCatalog(createExec("[]")),
    );

    expect(provider.shouldTriggerFileCompletion?.(["src/ind"], 0, 7)).toBe(
      true,
    );
    expect(baseProvider.shouldTriggerFileCompletion).toHaveBeenCalledWith(
      ["src/ind"],
      0,
      7,
    );
  });

  it("returns no first-word menu when no commands match the partial", async () => {
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      new CarapaceCommandCatalog(
        createExec(JSON.stringify([{ value: "git", display: "git" }])),
      ),
    );

    const suggestions = await provider.getSuggestions(
      ["!zz"],
      0,
      3,
      suggestionsOptions(),
    );

    expect(suggestions).toBeNull();
  });
});

describe("CarapaceCommandCatalog", () => {
  it("returns no candidates for malformed JSON", async () => {
    const catalog = new CarapaceCommandCatalog(createExec("not json"));

    await expect(catalog.load()).resolves.toEqual([]);
  });

  it("returns no candidates when Carapace cannot execute", async () => {
    const catalog = new CarapaceCommandCatalog(
      vi.fn(async () => {
        throw new Error("carapace is not installed");
      }),
    );

    await expect(catalog.load()).resolves.toEqual([]);
  });
  it("returns no candidates for valid JSON that is not a candidate array", async () => {
    const catalog = new CarapaceCommandCatalog(createExec("{}"));

    await expect(catalog.load()).resolves.toEqual([]);
  });

  it("uses values as labels and tolerates missing metadata", async () => {
    const catalog = new CarapaceCommandCatalog(
      createExec(
        JSON.stringify([
          { value: "git" },
          { value: "nu", display: "", description: "" },
          { value: 42 },
        ]),
      ),
    );

    await expect(catalog.load()).resolves.toEqual([
      { value: "git", label: "git" },
      { value: "nu", label: "nu" },
    ]);
  });
});

describe("BangCommandCompletionProvider full command-line completion", () => {
  function argumentExec(stdout: string) {
    return vi.fn(
      async (
        _command: string,
        _args: string[],
        _options?: {
          cwd?: string;
          env?: NodeJS.ProcessEnv;
          signal?: AbortSignal;
        },
      ) => ({
        stdout,
        stderr: "",
        code: 0,
        killed: false,
        truncated: false,
      }),
    );
  }

  function providerWith(
    exec: ReturnType<typeof argumentExec>,
    baseProvider: AutocompleteProvider = createBaseProvider(),
    options: ConstructorParameters<
      typeof BangCommandCompletionProvider
    >[3] = {},
  ) {
    return new BangCommandCompletionProvider(
      baseProvider,
      new CarapaceCommandCatalog(exec),
      exec,
      options,
    );
  }

  function expectArgumentCall(
    exec: ReturnType<typeof argumentExec>,
    args: string[],
  ) {
    expect(exec).toHaveBeenCalledWith(
      "carapace",
      args,
      expect.objectContaining({
        cwd: expect.any(String),
        env: expect.objectContaining({ CARAPACE_UNFILTERED: "1" }),
        signal: expect.any(AbortSignal),
      }),
    );
  }

  function expectLastArgumentCall(
    exec: ReturnType<typeof argumentExec>,
    args: string[],
  ) {
    expect(exec).toHaveBeenLastCalledWith(
      "carapace",
      args,
      expect.objectContaining({
        cwd: expect.any(String),
        env: expect.objectContaining({ CARAPACE_UNFILTERED: "1" }),
        signal: expect.any(AbortSignal),
      }),
    );
  }

  it("completes explicit Tab arguments through Carapace with unquoted tokens", async () => {
    const exec = argumentExec(
      JSON.stringify([
        {
          value: "checkout ",
          display: "checkout",
          description: "Switch branches",
        },
      ]),
    );
    const provider = providerWith(exec);

    const suggestions = await provider.getSuggestions(["!git che"], 0, 8, {
      signal: new AbortController().signal,
      force: true,
    });

    expectArgumentCall(exec, ["git", "nushell", "git", "che"]);
    expect(suggestions).toEqual({
      items: [
        {
          value: "checkout ",
          label: "checkout",
          description: "Switch branches",
        },
      ],
      prefix: "che",
    });
  });

  it("does not invoke Carapace automatically after the command word", async () => {
    const exec = argumentExec(
      JSON.stringify([{ value: "checkout ", display: "checkout" }]),
    );
    const provider = providerWith(exec);

    const suggestions = await provider.getSuggestions(["!git che"], 0, 8, {
      signal: new AbortController().signal,
    });

    expect(suggestions).toBeNull();
    expect(exec).not.toHaveBeenCalled();
  });

  it("completes subcommands, flags, values, and positionals in later segments", async () => {
    const exec = argumentExec("[]");
    const provider = providerWith(exec);
    const options = { signal: new AbortController().signal, force: true };

    await provider.getSuggestions(["!echo hi | git com"], 0, 18, options);
    expectLastArgumentCall(exec, ["git", "nushell", "git", "com"]);

    await provider.getSuggestions(["!git commit --cleanup="], 0, 22, options);
    expectLastArgumentCall(exec, [
      "git",
      "nushell",
      "git",
      "commit",
      "--cleanup=",
    ]);

    await provider.getSuggestions(["!git checkout "], 0, 14, options);
    expectLastArgumentCall(exec, ["git", "nushell", "git", "checkout", ""]);
  });

  it("strips .exe from the completer and command word", async () => {
    const exec = argumentExec("[]");
    const provider = providerWith(exec);

    await provider.getSuggestions(["!git.exe che"], 0, 12, {
      signal: new AbortController().signal,
      force: true,
    });

    expectArgumentCall(exec, ["git", "nushell", "git", "che"]);
  });

  it("completes quoted words with the unquoted token", async () => {
    const exec = argumentExec(
      JSON.stringify([
        { value: '"file with spaces.txt" ', display: "file with spaces.txt" },
      ]),
    );
    const provider = providerWith(exec);

    const suggestions = await provider.getSuggestions(['!cat "file w'], 0, 12, {
      signal: new AbortController().signal,
      force: true,
    });

    expectArgumentCall(exec, ["cat", "nushell", "cat", "file w"]);
    expect(suggestions?.prefix).toBe("file w");
  });

  it("completes inside command substitutions", async () => {
    const exec = argumentExec(
      JSON.stringify([{ value: "checkout ", display: "checkout" }]),
    );
    const provider = providerWith(exec);

    const suggestions = await provider.getSuggestions(
      ["!echo $(git che"],
      0,
      15,
      { signal: new AbortController().signal, force: true },
    );

    expectArgumentCall(exec, ["git", "nushell", "git", "che"]);
    expect(suggestions?.items[0]?.value).toBe("checkout ");
  });

  it("inserts Carapace values verbatim and preserves suffix text", () => {
    const provider = providerWith(argumentExec("[]"));
    const item: AutocompleteItem = {
      value: "checkout ",
      label: "checkout",
    };

    const result = provider.applyCompletion(["!git cheXYZ"], 0, 8, item, "che");

    expect(result.lines).toEqual(["!git checkout XYZ"]);
    expect(result.cursorCol).toBe(14);
  });

  it("preserves quoted file values and directory continuations", () => {
    const provider = providerWith(argumentExec("[]"));
    const quotedValue = '"file with spaces.txt" ';
    const quotedResult = provider.applyCompletion(
      ['!cat "file w"'],
      0,
      13,
      { value: quotedValue, label: "file with spaces.txt" },
      "file w",
    );
    expect(quotedResult.lines).toEqual([`!cat ${quotedValue}`]);
    expect(quotedResult.cursorCol).toBe(5 + quotedValue.length);

    const directoryResult = provider.applyCompletion(
      ["!cat sub"],
      0,
      8,
      { value: "subdir/", label: "subdir/" },
      "sub",
    );
    expect(directoryResult.lines).toEqual(["!cat subdir/"]);
    expect(directoryResult.cursorCol).toBe(12);
  });

  it("falls back to paths on empty explicit-Tab argument results", async () => {
    const pathItem: AutocompleteItem = {
      value: "file.txt ",
      label: "file.txt",
    };
    const baseProvider: AutocompleteProvider = {
      getSuggestions: vi.fn(async () => ({
        items: [pathItem],
        prefix: "./fi",
      })),
      applyCompletion: vi.fn((lines, cursorLine, cursorCol) => ({
        lines: ["base-applied"],
        cursorLine,
        cursorCol,
      })),
      shouldTriggerFileCompletion: vi.fn(() => true),
    };
    const exec = argumentExec("[]");
    const provider = providerWith(exec, baseProvider);
    const options = { signal: new AbortController().signal, force: true };

    const suggestions = await provider.getSuggestions(
      ["!cat ./fi"],
      0,
      9,
      options,
    );

    expectArgumentCall(exec, ["cat", "nushell", "cat", "./fi"]);
    expect(baseProvider.getSuggestions).toHaveBeenCalledWith(
      ["!cat ./fi"],
      0,
      9,
      options,
    );
    expect(suggestions).toEqual({ items: [pathItem], prefix: "./fi" });

    const applied = provider.applyCompletion(
      ["!cat ./fi"],
      0,
      9,
      pathItem,
      "./fi",
    );
    expect(baseProvider.applyCompletion).toHaveBeenCalledWith(
      ["!cat ./fi"],
      0,
      9,
      pathItem,
      "./fi",
    );
    expect(applied.lines).toEqual(["base-applied"]);
  });

  it("does not fall back to paths without explicit Tab", async () => {
    const baseProvider = createBaseProvider();
    const exec = argumentExec("[]");
    const provider = providerWith(exec, baseProvider);

    const suggestions = await provider.getSuggestions(["!cat ./fi"], 0, 9, {
      signal: new AbortController().signal,
    });

    expect(suggestions).toBeNull();
    expect(baseProvider.getSuggestions).not.toHaveBeenCalled();
  });

  it("falls back to paths for redirection targets only on explicit Tab", async () => {
    const pathItem: AutocompleteItem = {
      value: "./out.txt ",
      label: "out.txt",
    };
    const baseProvider: AutocompleteProvider = {
      getSuggestions: vi.fn(async () => ({
        items: [pathItem],
        prefix: "./out",
      })),
      applyCompletion: vi.fn((lines, cursorLine, cursorCol) => ({
        lines,
        cursorLine,
        cursorCol,
      })),
      shouldTriggerFileCompletion: vi.fn(() => true),
    };
    const exec = argumentExec("[]");
    const provider = providerWith(exec, baseProvider);
    const line = "!echo hi > ./out";

    const automatic = await provider.getSuggestions([line], 0, line.length, {
      signal: new AbortController().signal,
    });
    expect(automatic).toBeNull();
    expect(baseProvider.getSuggestions).not.toHaveBeenCalled();

    const forced = await provider.getSuggestions([line], 0, line.length, {
      signal: new AbortController().signal,
      force: true,
    });
    expect(forced).toEqual({ items: [pathItem], prefix: "./out" });
    expect(exec).not.toHaveBeenCalled();
  });

  it("returns null without path fallback for comments and malformed input", async () => {
    const baseProvider = createBaseProvider();
    const exec = argumentExec("[]");
    const provider = providerWith(exec, baseProvider);
    const options = { signal: new AbortController().signal, force: true };

    const comment = await provider.getSuggestions(
      ["!echo hi # comment"],
      0,
      18,
      options,
    );
    const malformed = await provider.getSuggestions(["!echo )"], 0, 7, options);

    expect(comment).toBeNull();
    expect(malformed).toBeNull();
    expect(baseProvider.getSuggestions).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it("returns null when explicit-Tab path fallback finds nothing", async () => {
    const baseProvider: AutocompleteProvider = {
      getSuggestions: vi.fn(async () => null),
      applyCompletion: vi.fn((lines, cursorLine, cursorCol) => ({
        lines,
        cursorLine,
        cursorCol,
      })),
      shouldTriggerFileCompletion: vi.fn(() => true),
    };
    const exec = argumentExec("[]");
    const provider = providerWith(exec, baseProvider);

    const suggestions = await provider.getSuggestions(["!cat ./fi"], 0, 9, {
      signal: new AbortController().signal,
      force: true,
    });

    expect(suggestions).toBeNull();
  });

  it("handles missing argument executor and Carapace failures", async () => {
    const providerWithoutExec = new BangCommandCompletionProvider(
      createBaseProvider(),
      new CarapaceCommandCatalog(argumentExec("[]")),
    );
    expect(
      await providerWithoutExec.getSuggestions(["!git che"], 0, 8, {
        signal: new AbortController().signal,
        force: true,
      }),
    ).toBeNull();

    const failingExec = vi.fn(async () => {
      throw new Error("carapace failed");
    });
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      new CarapaceCommandCatalog(failingExec),
      failingExec,
    );
    expect(
      await provider.getSuggestions(["!git che"], 0, 8, {
        signal: new AbortController().signal,
        force: true,
      }),
    ).toBeNull();
  });

  it("completes commands after a shell operator from the catalog", async () => {
    const exec = argumentExec(
      JSON.stringify([{ value: "git", display: "git" }]),
    );
    const catalog = new CarapaceCommandCatalog(exec);
    await catalog.load();
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      catalog,
      exec,
    );

    const suggestions = await provider.getSuggestions(
      ["!echo hi | gi"],
      0,
      13,
      { signal: new AbortController().signal },
    );

    expect(exec).toHaveBeenCalledWith("carapace", ["_carapace", "nushell", ""]);
    expect(suggestions?.prefix).toBe("gi");
    expect(suggestions?.items.map((item) => item.value)).toEqual(["git"]);
  });
});

describe("Carapace completion hot path", () => {
  interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
  }

  function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((resolvePromise) => {
      resolve = resolvePromise;
    });
    return { promise, resolve };
  }

  function result(stdout: string) {
    return {
      stdout,
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    };
  }

  function providerWithExec(
    exec: ReturnType<typeof vi.fn>,
    options: ConstructorParameters<
      typeof BangCommandCompletionProvider
    >[3] = {},
  ) {
    return new BangCommandCompletionProvider(
      createBaseProvider(),
      new CarapaceCommandCatalog(exec as never),
      exec as never,
      options,
    );
  }

  it("filters unfiltered candidates locally using quoted values, displays, and case config", () => {
    const items: AutocompleteItem[] = [
      { value: "checkout ", label: "checkout" },
      { value: '"file with spaces.txt" ', label: "file with spaces.txt" },
      { value: "--cleanup=strip ", label: "strip" },
      { value: "Git push ", label: "Git push" },
    ];

    expect(
      filterCarapaceCandidates(items, "che", {}).map((item) => item.value),
    ).toEqual(["checkout "]);
    expect(
      filterCarapaceCandidates(items, "file w", {}).map((item) => item.value),
    ).toEqual(['"file with spaces.txt" ']);
    expect(
      filterCarapaceCandidates(items, "--cleanup=s", {}).map(
        (item) => item.value,
      ),
    ).toEqual(["--cleanup=strip "]);
    expect(
      filterCarapaceCandidates(items, "git", {}).map((item) => item.value),
    ).toEqual([]);
    expect(
      filterCarapaceCandidates(items, "git", { CARAPACE_MATCH: "1" }).map(
        (item) => item.value,
      ),
    ).toEqual(["Git push "]);
    expect(
      filterCarapaceCandidates(items, "GIT", { CASE_INSENSITIVE: "1" }).map(
        (item) => item.value,
      ),
    ).toEqual(["Git push "]);
    expect(filterCarapaceCandidates(items, "", {})).toEqual(items);
  });

  it("builds cache keys from structural context excluding growing partials", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/bin", CARAPACE_MATCH: "" };
    const base = createCarapaceCacheKey(["git", "che"], "/project", env);

    expect(createCarapaceCacheKey(["git", "chec"], "/project", env)).toBe(base);
    expect(
      createCarapaceCacheKey(["git", "checkout", ""], "/project", env),
    ).not.toBe(base);
    expect(createCarapaceCacheKey(["git", "che"], "/other", env)).not.toBe(
      base,
    );
    expect(
      createCarapaceCacheKey(["git", "che"], "/project", {
        ...env,
        CARAPACE_MATCH: "1",
      }),
    ).not.toBe(base);
    expect(createCarapaceCacheKey(["git.exe", "che"], "/project", env)).toBe(
      base,
    );
    expect(createCarapaceCacheKey(["git", "sub/fi"], "/project", env)).not.toBe(
      createCarapaceCacheKey(["git", "sub"], "/project", env),
    );
    expect(createCarapaceCacheKey(["git", "sub/fi"], "/project", env)).toBe(
      createCarapaceCacheKey(["git", "sub/f"], "/project", env),
    );
    expect(
      createCarapaceCacheKey(["git", "--cleanup=s"], "/project", env),
    ).toBe(createCarapaceCacheKey(["git", "--cleanup=st"], "/project", env));
    expect(
      createCarapaceCacheKey(["git", "--cleanup="], "/project", env),
    ).not.toBe(createCarapaceCacheKey(["git", "--cl"], "/project", env));
  });

  it("fetches unfiltered candidates once per structural context and refilters locally", async () => {
    const exec = vi.fn(async () =>
      result(
        JSON.stringify([
          { value: "checkout ", display: "checkout" },
          { value: "cherry ", display: "cherry" },
          { value: "status ", display: "status" },
        ]),
      ),
    );
    const provider = providerWithExec(exec, {
      cwd: "/project",
      env: { PATH: "/bin" },
      now: () => 0,
    });
    const options = {
      signal: new AbortController().signal,
      force: true,
    };

    const first = await provider.getSuggestions(["!git che"], 0, 8, options);
    const second = await provider.getSuggestions(["!git chec"], 0, 9, options);

    expect(first?.items.map((item) => item.value)).toEqual([
      "checkout ",
      "cherry ",
    ]);
    expect(second?.items.map((item) => item.value)).toEqual(["checkout "]);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith(
      "carapace",
      ["git", "nushell", "git", "che"],
      expect.objectContaining({
        cwd: "/project",
        env: expect.objectContaining({
          PATH: "/bin",
          CARAPACE_UNFILTERED: "1",
        }),
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("expires non-empty argument cache entries after the argument TTL", async () => {
    let now = 0;
    let call = 0;
    const exec = vi.fn(async () => {
      call += 1;
      const value = call === 1 ? "checkout " : "checkout-new ";
      return result(JSON.stringify([{ value, display: value.trim() }]));
    });
    const provider = providerWithExec(exec, {
      cwd: "/project",
      now: () => now,
    });
    const options = { signal: new AbortController().signal, force: true };

    await provider.getSuggestions(["!git che"], 0, 8, options);
    now += CARAPACE_ARGUMENT_CACHE_TTL_MS - 1;
    await provider.getSuggestions(["!git chec"], 0, 9, options);
    expect(exec).toHaveBeenCalledTimes(1);

    now += 2;
    const refreshed = await provider.getSuggestions(
      ["!git chec"],
      0,
      9,
      options,
    );
    expect(exec).toHaveBeenCalledTimes(2);
    expect(refreshed?.items.map((item) => item.value)).toEqual([
      "checkout-new ",
    ]);
  });

  it("caches empty argument results only briefly", async () => {
    let now = 0;
    const exec = vi.fn(async () => result("[]"));
    const provider = providerWithExec(exec, {
      cwd: "/project",
      now: () => now,
    });
    const options = { signal: new AbortController().signal, force: true };

    await provider.getSuggestions(["!git che"], 0, 8, options);
    now += CARAPACE_EMPTY_CACHE_TTL_MS - 1;
    await provider.getSuggestions(["!git chec"], 0, 9, options);
    expect(exec).toHaveBeenCalledTimes(1);

    now += 2;
    await provider.getSuggestions(["!git chec"], 0, 9, options);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("invalidates cached candidates when the structural context changes", async () => {
    const exec = vi.fn(async () =>
      result(JSON.stringify([{ value: "checkout ", display: "checkout" }])),
    );
    const provider = providerWithExec(exec, {
      cwd: "/project",
      now: () => 0,
    });
    const options = { signal: new AbortController().signal, force: true };

    await provider.getSuggestions(["!git che"], 0, 8, options);
    await provider.getSuggestions(["!git checkout "], 0, 14, options);
    await provider.getSuggestions(["!git che"], 0, 8, options);

    expect(exec).toHaveBeenCalledTimes(3);
  });

  it("coalesces duplicate in-flight requests for the same cache key", async () => {
    const pending = deferred<ReturnType<typeof result>>();
    const exec = vi.fn(() => pending.promise);
    const provider = providerWithExec(exec, {
      cwd: "/project",
      now: () => 0,
    });
    const options = { signal: new AbortController().signal, force: true };

    const firstPromise = provider.getSuggestions(["!git che"], 0, 8, options);
    const secondPromise = provider.getSuggestions(["!git chec"], 0, 9, options);
    expect(exec).toHaveBeenCalledTimes(1);

    pending.resolve(
      result(
        JSON.stringify([
          { value: "checkout ", display: "checkout" },
          { value: "cherry ", display: "cherry" },
        ]),
      ),
    );
    const [first, second] = await Promise.all([firstPromise, secondPromise]);

    expect(first?.items.map((item) => item.value)).toEqual([
      "checkout ",
      "cherry ",
    ]);
    expect(second?.items.map((item) => item.value)).toEqual(["checkout "]);
  });

  it("cancels older generations and never applies stale results", async () => {
    const firstPending = deferred<ReturnType<typeof result>>();
    const secondPending = deferred<ReturnType<typeof result>>();
    const signals: Array<AbortSignal | undefined> = [];
    const exec = vi.fn(
      (
        _command: string,
        _args: string[],
        options?: { signal?: AbortSignal },
      ) => {
        signals.push(options?.signal);
        return signals.length === 1
          ? firstPending.promise
          : secondPending.promise;
      },
    );
    const provider = providerWithExec(exec, {
      cwd: "/project",
      now: () => 0,
    });
    const options = { signal: new AbortController().signal, force: true };

    const firstPromise = provider.getSuggestions(["!git che"], 0, 8, options);
    expect(signals[0]?.aborted).toBe(false);
    const secondPromise = provider.getSuggestions(
      ["!git checkout "],
      0,
      14,
      options,
    );
    expect(signals[0]?.aborted).toBe(true);

    firstPending.resolve(
      result(JSON.stringify([{ value: "stale ", display: "stale" }])),
    );
    secondPending.resolve(
      result(JSON.stringify([{ value: "fresh ", display: "fresh" }])),
    );
    const [first, second] = await Promise.all([firstPromise, secondPromise]);

    expect(first).toBeNull();
    expect(second?.items.map((item) => item.value)).toEqual(["fresh "]);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("ignores a caller-aborted explicit Tab request", async () => {
    const pending = deferred<ReturnType<typeof result>>();
    const exec = vi.fn(() => pending.promise);
    const provider = providerWithExec(exec, {
      cwd: "/project",
      now: () => 0,
    });
    const controller = new AbortController();

    const promise = provider.getSuggestions(["!git che"], 0, 8, {
      signal: controller.signal,
      force: true,
    });
    controller.abort();

    expect(await promise).toBeNull();
    pending.resolve(
      result(JSON.stringify([{ value: "checkout ", display: "checkout" }])),
    );
  });

  it("invalidates argument cache when relevant environment inputs change", async () => {
    const env: NodeJS.ProcessEnv = { PATH: "/bin" };
    const exec = vi.fn(async () =>
      result(JSON.stringify([{ value: "checkout ", display: "checkout" }])),
    );
    const provider = providerWithExec(exec, {
      cwd: "/project",
      env,
      now: () => 0,
    });
    const options = { signal: new AbortController().signal, force: true };

    await provider.getSuggestions(["!git che"], 0, 8, options);
    env["CARAPACE_MATCH"] = "1";
    await provider.getSuggestions(["!git che"], 0, 8, options);

    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("uses command cache for automatic completion without blocking", async () => {
    const pending = deferred<ReturnType<typeof result>>();
    const exec = vi.fn(() => pending.promise);
    const catalog = new CarapaceCommandCatalog(exec as never);
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      catalog,
    );

    catalog.prefetch();
    expect(exec).toHaveBeenCalledTimes(1);
    expect(
      await provider.getSuggestions(["!"], 0, 1, suggestionsOptions()),
    ).toBeNull();

    pending.resolve(result(JSON.stringify([{ value: "git", display: "git" }])));
    await catalog.refresh();

    const cached = await provider.getSuggestions(
      ["!"],
      0,
      1,
      suggestionsOptions(),
    );
    expect(cached?.items.map((item) => item.value)).toEqual(["git"]);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("awaits command cache for explicit Tab", async () => {
    const pending = deferred<ReturnType<typeof result>>();
    const exec = vi.fn(() => pending.promise);
    const catalog = new CarapaceCommandCatalog(exec as never);
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      catalog,
    );

    const promise = provider.getSuggestions(["!"], 0, 1, {
      signal: new AbortController().signal,
      force: true,
    });
    expect(exec).toHaveBeenCalledTimes(1);
    pending.resolve(result(JSON.stringify([{ value: "git", display: "git" }])));

    expect((await promise)?.items.map((item) => item.value)).toEqual(["git"]);
  });

  it("refreshes stale command cache in the background and on explicit Tab", async () => {
    let now = 0;
    let call = 0;
    const exec = vi.fn(async () => {
      call += 1;
      const value = call === 1 ? "git" : "gh";
      return result(JSON.stringify([{ value, display: value }]));
    });
    const catalog = new CarapaceCommandCatalog(exec as never, {
      now: () => now,
    });

    await catalog.load();
    expect(catalog.getCached()?.map((item) => item.value)).toEqual(["git"]);
    now += CARAPACE_COMMAND_CATALOG_TTL_MS - 1;
    expect(catalog.getCached()?.map((item) => item.value)).toEqual(["git"]);
    expect(exec).toHaveBeenCalledTimes(1);

    now += 2;
    expect(catalog.getCached()?.map((item) => item.value)).toEqual(["git"]);
    expect(exec).toHaveBeenCalledTimes(2);
    expect((await catalog.refresh())?.map((item) => item.value)).toEqual([
      "gh",
    ]);
  });

  it("caches empty command results only briefly", async () => {
    let now = 0;
    const exec = vi.fn(async () => result("[]"));
    const catalog = new CarapaceCommandCatalog(exec as never, {
      now: () => now,
    });

    await catalog.load();
    now += CARAPACE_EMPTY_CACHE_TTL_MS - 1;
    expect(catalog.getCached()).toEqual([]);
    expect(exec).toHaveBeenCalledTimes(1);

    now += 2;
    expect(catalog.getCached()).toEqual([]);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("prefetches the argument position after accepting a command", async () => {
    const exec = vi.fn(async (_command: string, args: string[]) =>
      args[0] === "_carapace"
        ? result(JSON.stringify([{ value: "git", display: "git" }]))
        : result(JSON.stringify([{ value: "checkout ", display: "checkout" }])),
    );
    const catalog = new CarapaceCommandCatalog(exec as never);
    await catalog.load();
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      catalog,
      exec as never,
      { cwd: "/project", env: { PATH: "/bin" } },
    );

    const applied = provider.applyCompletion(
      ["!gi"],
      0,
      3,
      { value: "git", label: "git" },
      "gi",
    );

    expect(applied.lines).toEqual(["!git "]);
    expect(exec).toHaveBeenLastCalledWith(
      "carapace",
      ["git", "nushell", "git", ""],
      expect.objectContaining({
        cwd: "/project",
        env: expect.objectContaining({
          PATH: "/bin",
          CARAPACE_UNFILTERED: "1",
        }),
      }),
    );

    const suggestions = await provider.getSuggestions(["!git "], 0, 5, {
      signal: new AbortController().signal,
      force: true,
    });
    expect(suggestions?.items.map((item) => item.value)).toEqual(["checkout "]);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("prefetches argument candidates when whitespace completes the command word", async () => {
    const exec = vi.fn(async (_command: string, args: string[]) =>
      args[0] === "_carapace"
        ? result(JSON.stringify([{ value: "git", display: "git" }]))
        : result(JSON.stringify([{ value: "checkout ", display: "checkout" }])),
    );
    const catalog = new CarapaceCommandCatalog(exec as never);
    await catalog.load();
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      catalog,
      exec as never,
      { cwd: "/project", env: { PATH: "/bin" } },
    );

    const automatic = await provider.getSuggestions(
      ["!git "],
      0,
      5,
      suggestionsOptions(),
    );
    expect(automatic).toBeNull();
    expect(exec).toHaveBeenLastCalledWith(
      "carapace",
      ["git", "nushell", "git", ""],
      expect.objectContaining({
        env: expect.objectContaining({ CARAPACE_UNFILTERED: "1" }),
      }),
    );

    const forced = await provider.getSuggestions(["!git "], 0, 5, {
      signal: new AbortController().signal,
      force: true,
    });
    expect(forced?.items.map((item) => item.value)).toEqual(["checkout "]);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("does not speculatively prefetch while a command name is still partial", async () => {
    const exec = vi.fn(async (_command: string, args: string[]) =>
      args[0] === "_carapace"
        ? result(JSON.stringify([{ value: "git", display: "git" }]))
        : result(JSON.stringify([{ value: "checkout ", display: "checkout" }])),
    );
    const catalog = new CarapaceCommandCatalog(exec as never);
    await catalog.load();
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      catalog,
      exec as never,
      { cwd: "/project" },
    );

    const suggestions = await provider.getSuggestions(
      ["!git"],
      0,
      4,
      suggestionsOptions(),
    );

    expect(suggestions?.items.map((item) => item.value)).toEqual(["git"]);
    expect(exec).toHaveBeenCalledTimes(1);
  });
});

function executeProcess(command: string, args: string[]) {
  return new Promise<{
    stdout: string;
    stderr: string;
    code: number;
    killed: boolean;
    truncated: boolean;
  }>((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        code: code ?? 1,
        killed: false,
        truncated: false,
      });
    });
  });
}

const carapaceProbe = spawnSync("carapace", ["--version"], {
  stdio: "ignore",
  windowsHide: true,
});
const itWithCarapace =
  carapaceProbe.error || carapaceProbe.status !== 0 ? it.skip : it;

describe("Carapace command-list contract", () => {
  itWithCarapace("loads command completions from the real binary", async () => {
    const catalog = new CarapaceCommandCatalog(executeProcess);

    const commands = await catalog.load();

    expect(commands.length).toBeGreaterThan(0);
    expect(commands.some((item) => item.value === "git")).toBe(true);
    expect(
      commands.some((item) => item.value === "ERR" || item.value === "_"),
    ).toBe(false);
  });
});
