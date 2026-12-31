import { describe, expect, it } from "vitest";

import type { HistoryEntry } from "../history/types";
import type { PickerCorpus } from "./corpus";
import { describePickerRow, matchPickerRows } from "./display";
import { buildPickerRow } from "./rows";
import { createPickerSearcher } from "./search";

const NOW_NS = 1_700_000_000_000_000_000_000n;

function entry(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id: "e1",
    timestampNs: NOW_NS - 1_000_000_000n,
    durationNs: 1n,
    exit: 0,
    command: "git status",
    cwd: "/home/u/project",
    session: "s1",
    hostname: "myhost:me",
    author: "me",
    ...overrides,
  };
}

function corpusOf(commands: string[]): PickerCorpus {
  const rows = commands.map((command, i) =>
    buildPickerRow(entry({ id: `e${i}`, command }), {
      host: "myhost",
      score: 0,
    }),
  );
  return {
    rows,
    byId: new Map(rows.map((row) => [row.id, row])),
    ids: rows.map((row) => row.id),
  };
}

describe("describePickerRow", () => {
  it("uses flattened command text as the label and metadata as description", () => {
    const corpus = corpusOf(["git status"]);
    const row = corpus.byId.get("e0")!;
    const display = describePickerRow(row, NOW_NS, "/home/u");
    expect(display.label).toBe("git status");
    expect(display.description).toContain("~/project");
  });
});

describe("matchPickerRows", () => {
  it("returns ranked matches restricted to the picker item list", async () => {
    const corpus = corpusOf(["git status", "npm test", "git push"]);
    const searcher = createPickerSearcher(corpus);
    // Only a subset of corpus ids is presented as picker items.
    const items = ["e2", "e0"];
    const result = await matchPickerRows(searcher, items, "git");
    expect(result).toHaveLength(2);
    expect(result).toEqual(expect.arrayContaining(["e0", "e2"]));
    // A narrower query keeps only the real match, in rank order.
    await expect(matchPickerRows(searcher, items, "status")).resolves.toEqual([
      "e0",
    ]);
  });
});
