import { describe, expect, it } from "vitest";

import type { HistoryEntry } from "../history/types";
import type { PickerCorpus } from "./corpus";
import { buildPickerRow, type PickerRow } from "./rows";
import { createPickerSearcher } from "./search";

const NOW_NS = 1_700_000_000_000_000_000_000n;

function entry(id: string, command: string, timestampNs: bigint): HistoryEntry {
  return {
    id,
    timestampNs,
    durationNs: 1n,
    exit: 0,
    command,
    cwd: "/work/project",
    session: "s1",
    hostname: "myhost:me",
    author: "me",
  };
}

function corpusOf(
  specs: readonly { id: string; command: string; timestampNs?: bigint }[],
): PickerCorpus {
  const rows: PickerRow[] = specs.map((spec) =>
    buildPickerRow(
      entry(spec.id, spec.command, spec.timestampNs ?? NOW_NS - 1_000_000_000n),
      { host: "myhost", score: 0 },
    ),
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  return { rows, byId, ids: rows.map((row) => row.id) };
}

describe("createPickerSearcher", () => {
  it("returns the initial order for an empty query", async () => {
    const corpus = corpusOf([
      { id: "a", command: "git status" },
      { id: "b", command: "git push" },
    ]);
    const searcher = createPickerSearcher(corpus);
    await expect(searcher.find("")).resolves.toEqual(["a", "b"]);
  });

  it("fuzzy-matches command text and ranks better matches first", async () => {
    const corpus = corpusOf([
      { id: "exact", command: "git status" },
      { id: "fuzzy", command: "gist status --short" },
      { id: "none", command: "npm test" },
    ]);
    const searcher = createPickerSearcher(corpus);
    const result = await searcher.find("gstatus");
    expect(result).toContain("exact");
    expect(result).not.toContain("none");
    // The contiguous "git status" match outranks the scattered one.
    expect(result[0]).toBe("exact");
  });

  it("applies smart-case: uppercase queries become case-sensitive", async () => {
    const corpus = corpusOf([
      { id: "lower", command: "git status" },
      { id: "upper", command: "Git Status" },
    ]);
    const searcher = createPickerSearcher(corpus);

    // All-lowercase query is case-insensitive → both match.
    const lower = await searcher.find("git");
    expect(lower).toEqual(expect.arrayContaining(["lower", "upper"]));

    // Uppercase query is case-sensitive → only the capitalised row.
    const upper = await searcher.find("Git");
    expect(upper).toEqual(["upper"]);
  });

  it("supports extended operators: prefix, suffix, exact, inverse, or", async () => {
    const corpus = corpusOf([
      { id: "p1", command: "git status" },
      { id: "p2", command: "git push origin main" },
      { id: "p3", command: "npm test" },
    ]);
    const searcher = createPickerSearcher(corpus);

    const prefix = await searcher.find("^git");
    expect(prefix).toEqual(expect.arrayContaining(["p1", "p2"]));
    expect(prefix).not.toContain("p3");
    const suffix = await searcher.find("main$");
    expect(suffix).toEqual(["p2"]);
    const exact = await searcher.find("'git status");
    expect(exact).toEqual(["p1"]);
    const inverse = await searcher.find("git !push");
    expect(inverse).toEqual(["p1"]);
    // fzf's `|` OR is a standalone token (space-separated), matching real fzf.
    const either = await searcher.find("npm | status");
    expect(either).toEqual(expect.arrayContaining(["p1", "p3"]));
    expect(either).not.toContain("p2");
  });

  it("breaks fuzzy-score ties by recency (newest execution first)", async () => {
    const corpus = corpusOf([
      {
        id: "old",
        command: "git status",
        timestampNs: NOW_NS - 10_000_000_000n,
      },
      {
        id: "new",
        command: "git status",
        timestampNs: NOW_NS - 1_000_000_000n,
      },
    ]);
    const searcher = createPickerSearcher(corpus);
    // Identical command text → identical fuzzy score → recency decides.
    await expect(searcher.find("git status")).resolves.toEqual(["new", "old"]);
  });

  it("returns every match — the corpus is never capped", async () => {
    const corpus = corpusOf(
      Array.from({ length: 200 }, (_, i) => ({
        id: `e${i}`,
        command: `echo value-${i}`,
      })),
    );
    const searcher = createPickerSearcher(corpus);
    const result = await searcher.find("echo");
    expect(result).toHaveLength(200);
  });

  it("cancels a superseded search when a newer query starts", async () => {
    const corpus = corpusOf(
      Array.from({ length: 5000 }, (_, i) => ({
        id: `e${i}`,
        command: `command number ${i} with some text`,
      })),
    );
    const searcher = createPickerSearcher(corpus);

    const first = searcher.find("comm");
    const second = searcher.find("command number 42");
    await expect(first).rejects.toBeDefined();
    const secondResult = await second;
    expect(secondResult[0]).toBe("e42");
  });
});
