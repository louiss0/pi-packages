import { describe, expect, it, vi } from "vitest";

import type { HistoryEntry } from "../history/types";
import type {
  AtuinHistoryStore,
  CommandRunStats,
  HistoryEntriesQuery,
} from "../history/types";
import {
  buildPickerCorpus,
  PickerCorpusCancelled,
  removePickerCorpusRow,
  type PickerCorpusQuery,
} from "./corpus";

const NOW_NS = 1_700_000_000_000_000_000_000n;

const QUERY: PickerCorpusQuery = {
  context: { session: "s1", cwd: "/work/project", host: "myhost" },
  modes: ["global"],
};

function entry(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id: "e1",
    timestampNs: NOW_NS - 1_000_000_000n,
    durationNs: 1n,
    exit: 0,
    command: "git status",
    cwd: "/work/project",
    session: "s1",
    hostname: "myhost:me",
    author: "me",
    ...overrides,
  };
}

function stats(
  command: string,
  overrides: Partial<CommandRunStats> = {},
): CommandRunStats {
  return {
    command,
    runs: 1,
    lastTimestampNs: NOW_NS - 1_000_000_000n,
    cwdRuns: 0,
    ...overrides,
  };
}

function fakeStore(input: {
  entries?: HistoryEntry[];
  stats?: CommandRunStats[];
}): { store: AtuinHistoryStore; queries: HistoryEntriesQuery[] } {
  const queries: HistoryEntriesQuery[] = [];
  const store: AtuinHistoryStore = {
    path: "/fake/history.db",
    countEntries: () => 0,
    queryEntries: () => [],
    iterateEntries: (query) => {
      queries.push(query);
      return input.entries ?? [];
    },
    queryCommandStats: () => input.stats ?? [],
    rankCommands: () => [],
    close: vi.fn(),
  };
  return { store, queries };
}

describe("buildPickerCorpus", () => {
  it("scans the full corpus without a limit and keeps every execution", async () => {
    const entries = Array.from({ length: 25 }, (_, i) =>
      entry({
        id: `e${i}`,
        command: `cmd-${i}`,
        timestampNs: NOW_NS - BigInt(i) * 1_000_000_000n,
      }),
    );
    const { store, queries } = fakeStore({ entries });
    const corpus = await buildPickerCorpus(store, QUERY, { nowNs: NOW_NS });

    expect(corpus.rows).toHaveLength(25);
    expect(corpus.ids).toHaveLength(25);
    expect(corpus.byId.size).toBe(25);
    // No LIMIT/OFFSET is ever applied to the entry scan.
    expect(queries[0]!.limit).toBeUndefined();
    expect(queries[0]!.offset).toBeUndefined();
    expect(queries[0]!.includeDeleted).toBeUndefined();
  });

  it("orders rows by cwd-boosted frecency, then recency, then id", async () => {
    const entries = [
      entry({ id: "hot-cmd-new", command: "hot", timestampNs: NOW_NS - 1n }),
      entry({
        id: "hot-cmd-old",
        command: "hot",
        timestampNs: NOW_NS - 100n,
      }),
      entry({
        id: "cold-cmd",
        command: "cold",
        timestampNs: NOW_NS - 2n,
      }),
    ];
    const { store } = fakeStore({
      entries,
      stats: [
        // "hot" ran often and recently → higher frecency.
        stats("hot", {
          runs: 50,
          lastTimestampNs: NOW_NS - 1n,
          cwdRuns: 10,
        }),
        stats("cold", {
          runs: 1,
          lastTimestampNs: NOW_NS - 2n,
          cwdRuns: 0,
        }),
      ],
    });
    const corpus = await buildPickerCorpus(store, QUERY, { nowNs: NOW_NS });

    expect(corpus.ids).toEqual(["hot-cmd-new", "hot-cmd-old", "cold-cmd"]);
    expect(corpus.rows[0]!.score).toBeGreaterThan(corpus.rows[2]!.score);
  });

  it("yields to the event loop between chunks", async () => {
    const entries = Array.from({ length: 5 }, (_, i) =>
      entry({ id: `e${i}`, command: `c${i}` }),
    );
    const { store } = fakeStore({ entries });
    const yieldToEventLoop = vi.fn(async () => undefined);
    await buildPickerCorpus(store, QUERY, {
      nowNs: NOW_NS,
      chunkSize: 2,
      yieldToEventLoop,
    });
    // 5 rows / chunk 2 → yields after rows 2 and 4 (not after the last).
    expect(yieldToEventLoop).toHaveBeenCalledTimes(2);
  });

  it("throws PickerCorpusCancelled when the signal aborts mid-scan", async () => {
    const controller = new AbortController();
    const entries = Array.from({ length: 10 }, (_, i) =>
      entry({ id: `e${i}`, command: `c${i}` }),
    );
    const { store } = fakeStore({ entries });
    const yieldToEventLoop = vi.fn(async () => {
      controller.abort();
    });
    await expect(
      buildPickerCorpus(store, QUERY, {
        nowNs: NOW_NS,
        chunkSize: 2,
        yieldToEventLoop,
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(PickerCorpusCancelled);
  });

  it("marks foreign hosts against the query context host", async () => {
    const { store } = fakeStore({
      entries: [
        entry({ id: "local", hostname: "myhost:me" }),
        entry({ id: "remote", hostname: "other:ci" }),
      ],
    });
    const corpus = await buildPickerCorpus(store, QUERY, { nowNs: NOW_NS });
    expect(corpus.byId.get("local")!.foreignHost).toBeUndefined();
    expect(corpus.byId.get("remote")!.foreignHost).toBe("other");
  });
});

describe("removePickerCorpusRow", () => {
  it("removes the row from rows/ids/byId and preserves order", async () => {
    const entries = [
      entry({ id: "a", command: "cmd-a" }),
      entry({ id: "b", command: "cmd-b" }),
      entry({ id: "c", command: "cmd-c" }),
    ];
    const { store } = fakeStore({ entries });
    const corpus = await buildPickerCorpus(store, QUERY, { nowNs: NOW_NS });
    expect(corpus.ids).toEqual(["a", "b", "c"]);

    expect(removePickerCorpusRow(corpus, "b")).toBe(true);
    expect(corpus.ids).toEqual(["a", "c"]);
    expect(corpus.rows.map((row) => row.id)).toEqual(["a", "c"]);
    expect(corpus.byId.has("b")).toBe(false);
    expect(corpus.byId.get("a")!.command).toBe("cmd-a");

    // Missing ids are a no-op.
    expect(removePickerCorpusRow(corpus, "b")).toBe(false);
    expect(removePickerCorpusRow(corpus, "missing")).toBe(false);
    expect(corpus.ids).toEqual(["a", "c"]);
  });
});
