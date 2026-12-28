import { spawn, spawnSync } from "node:child_process";

import type {
  AutocompleteItem,
  AutocompleteProvider,
} from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";

import {
  BangCommandCompletionProvider,
  CarapaceCommandCatalog,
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
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      new CarapaceCommandCatalog(exec),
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
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      new CarapaceCommandCatalog(exec),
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
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      new CarapaceCommandCatalog(exec),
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
    const provider = new BangCommandCompletionProvider(
      createBaseProvider(),
      new CarapaceCommandCatalog(exec),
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
    return vi.fn(async (_command: string, _args: string[]) => ({
      stdout,
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    }));
  }

  function providerWith(
    exec: ReturnType<typeof argumentExec>,
    baseProvider: AutocompleteProvider = createBaseProvider(),
  ) {
    return new BangCommandCompletionProvider(
      baseProvider,
      new CarapaceCommandCatalog(exec),
      exec,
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

    expect(exec).toHaveBeenCalledWith("carapace", [
      "git",
      "nushell",
      "git",
      "che",
    ]);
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
    expect(exec).toHaveBeenLastCalledWith("carapace", [
      "git",
      "nushell",
      "git",
      "com",
    ]);

    await provider.getSuggestions(["!git commit --cleanup="], 0, 22, options);
    expect(exec).toHaveBeenLastCalledWith("carapace", [
      "git",
      "nushell",
      "git",
      "commit",
      "--cleanup=",
    ]);

    await provider.getSuggestions(["!git checkout "], 0, 14, options);
    expect(exec).toHaveBeenLastCalledWith("carapace", [
      "git",
      "nushell",
      "git",
      "checkout",
      "",
    ]);
  });

  it("strips .exe from the completer and command word", async () => {
    const exec = argumentExec("[]");
    const provider = providerWith(exec);

    await provider.getSuggestions(["!git.exe che"], 0, 12, {
      signal: new AbortController().signal,
      force: true,
    });

    expect(exec).toHaveBeenCalledWith("carapace", [
      "git",
      "nushell",
      "git",
      "che",
    ]);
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

    expect(exec).toHaveBeenCalledWith("carapace", [
      "cat",
      "nushell",
      "cat",
      "file w",
    ]);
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

    expect(exec).toHaveBeenCalledWith("carapace", [
      "git",
      "nushell",
      "git",
      "che",
    ]);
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

    expect(exec).toHaveBeenCalledWith("carapace", [
      "cat",
      "nushell",
      "cat",
      "./fi",
    ]);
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
    const provider = providerWith(exec);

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
