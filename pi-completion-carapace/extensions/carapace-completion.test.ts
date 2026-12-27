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
