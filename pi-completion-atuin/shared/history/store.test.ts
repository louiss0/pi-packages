/**
 * Integration tests for the read-only history store: real `history.db`
 * fixtures built from the vendored pinned 18.30.x migrations, exercising
 * every filter mode end-to-end plus ranking, dedup, and the large-history
 * budget.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  historyRow,
  makeHistoryDb,
  type HistoryFixtureRow,
} from "../../test/history-fixtures";
import { makeSqliteDb, pinnedMigrationRows } from "../../test/sqlite-fixtures";
import { uuidv7 } from "./session";
import { openAtuinHistoryStore, openNodeHistorySqlite } from "./store";
import type {
  AtuinFilterMode,
  AtuinHistoryStore,
  HistoryQueryContext,
} from "./types";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-history-store-test-"));
  dbPath = join(dir, "history.db");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** T0 = 2023-11-14T22:13:20Z in Unix nanoseconds. */
const T0 = 1_700_000_000_000_000_000n;
const SECOND_NS = 1_000_000_000n;
const at = (seconds: number): bigint => T0 + BigInt(seconds) * SECOND_NS;

// Platform-native cwds so the workspace LIKE prefix (built with `path.sep`)
// matches on every OS.
const REPO = join("work", "repo");
const REPO_SUB = join(REPO, "sub");
const REPO_SIBLING = join("work", "repo-server");
const ELSEWHERE = join("elsewhere", "dir");

const SESSION_A = "sess-A";
const SESSION_B = "sess-B";
/** UUIDv7 whose embedded start is T0 + 45s. */
const SESSION_PRELOAD = uuidv7(1_700_000_045_000);
const PRELOAD_START_NS = 1_700_000_045_000n * 1_000_000n;

const CTX: HistoryQueryContext = {
  session: SESSION_A,
  cwd: REPO_SUB,
  host: "myhost",
  vcsRoot: REPO,
};

/** Fixture row defaulting to the `myhost:alice` origin the context uses. */
function row(overrides: Parameters<typeof historyRow>[0]): HistoryFixtureRow {
  return historyRow({ hostname: "myhost:alice", ...overrides });
}

/** The fixture corpus; `command` is the only required field per row. */
function fixtureRows(): HistoryFixtureRow[] {
  return [
    row({
      id: "r1",
      command: "git status",
      cwd: REPO_SUB,
      session: SESSION_A,
      timestamp: at(10),
    }),
    row({
      id: "r2",
      command: "git status",
      cwd: REPO,
      session: SESSION_B,
      timestamp: at(20),
    }),
    row({
      id: "r3",
      command: "ls -la",
      cwd: REPO,
      session: SESSION_A,
      hostname: "otherhost:bob",
      timestamp: at(30),
    }),
    row({
      id: "r4",
      command: "npm test",
      cwd: ELSEWHERE,
      session: SESSION_A,
      timestamp: at(40),
    }),
    row({
      id: "r5",
      command: "git status",
      cwd: REPO_SUB,
      session: SESSION_A,
      timestamp: at(50),
      deletedAt: at(60),
    }),
    row({
      id: "r6",
      command: "deploy prod",
      cwd: REPO,
      session: SESSION_A,
      timestamp: at(70),
      exit: 1,
      authorKind: 2,
    }),
    row({
      id: "r7",
      command: "old cmd",
      cwd: REPO,
      session: SESSION_A,
      timestamp: at(5),
    }),
    row({
      id: "r8",
      command: "sibling cmd",
      cwd: REPO_SIBLING,
      session: SESSION_A,
      timestamp: at(80),
    }),
    row({
      id: "r9",
      command: "still running",
      cwd: REPO,
      session: SESSION_A,
      timestamp: at(90),
      exit: -1,
      duration: -1,
    }),
    row({
      id: "r10",
      command: "legacy host cmd",
      cwd: REPO,
      session: SESSION_A,
      hostname: "myhost", // colonless legacy origin
      timestamp: at(46),
    }),
    row({
      id: "r11",
      command: "empty user cmd",
      cwd: REPO,
      session: SESSION_A,
      hostname: "myhost:", // empty user half
      timestamp: at(47),
      exit: 3,
    }),
    row({
      id: "r12",
      command: "preload cmd",
      cwd: REPO,
      session: SESSION_PRELOAD,
      timestamp: at(100),
    }),
    row({
      id: "r13",
      command: "failed cmd",
      cwd: REPO,
      session: SESSION_A,
      timestamp: at(95),
      exit: 2,
    }),
    row({
      id: "r14",
      command: "cwd fav",
      cwd: REPO_SUB,
      session: SESSION_A,
      timestamp: at(15),
    }),
    row({
      id: "r15",
      command: "other fav",
      cwd: REPO,
      session: SESSION_A,
      timestamp: at(16),
    }),
  ];
}

function openStore(): AtuinHistoryStore {
  makeHistoryDb(dbPath, fixtureRows());
  const result = openAtuinHistoryStore(dbPath);
  if (!result.ok) {
    throw new Error(
      `fixture store failed to open: ${result.unavailable.detail}`,
    );
  }
  return result.store;
}

function ids(
  store: AtuinHistoryStore,
  modes: readonly AtuinFilterMode[] = ["global"],
  context = CTX,
) {
  return store
    .queryEntries({ context, modes })
    .map((entry) => entry.id)
    .sort();
}

describe("openAtuinHistoryStore", () => {
  it("reports missing for an absent file", () => {
    const result = openAtuinHistoryStore(join(dir, "nope.db"));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.unavailable.state).toBe("missing");
    }
  });

  it("reports unknown for a non-SQLite file", () => {
    writeFileSync(dbPath, "this is not a sqlite database");
    const result = openAtuinHistoryStore(dbPath);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.unavailable.state).toBe("unknown");
    }
  });

  it("reports incompatible for a partial migration set", () => {
    makeSqliteDb(dbPath, "history", {
      migrations: pinnedMigrationRows("history").slice(0, 5),
    });
    const result = openAtuinHistoryStore(dbPath);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.unavailable.state).toBe("incompatible");
      expect(result.unavailable.mismatch).toBe("outdated");
    }
  });

  it("opens a pinned fixture and closes cleanly", () => {
    const store = openStore();
    expect(store.countEntries()).toBe(14);
    store.close();
  });
});

describe("filter modes", () => {
  let store: AtuinHistoryStore;
  beforeEach(() => {
    store = openStore();
  });
  afterEach(() => store.close());

  it("global returns every live row, newest first", () => {
    const entries = store.queryEntries({ context: CTX, modes: ["global"] });
    expect(entries.map((e) => e.id)).toEqual([
      "r12",
      "r13",
      "r9",
      "r8",
      "r6",
      "r11",
      "r10",
      "r4",
      "r3",
      "r2",
      "r15",
      "r14",
      "r1",
      "r7",
    ]);
    expect(store.countEntries({ context: CTX, modes: ["global"] })).toBe(14);
  });

  it("includeDeleted surfaces soft-deleted rows", () => {
    const entries = store.queryEntries({
      context: CTX,
      modes: ["global"],
      includeDeleted: true,
    });
    expect(entries).toHaveLength(15);
    const deleted = entries.find((e) => e.id === "r5");
    expect(deleted?.deletedAtNs).toBe(at(60));
    // r5 (ts 50) sorts between r6 (70) and r11 (47).
    expect(entries.map((e) => e.id).indexOf("r5")).toBe(5);
  });

  it("host matches host:user, colonless, and empty-user origins", () => {
    const hostIds = ids(store, ["host"]);
    // Everything except r3 (otherhost:bob) and deleted r5.
    expect(hostIds).toEqual([
      "r1",
      "r10",
      "r11",
      "r12",
      "r13",
      "r14",
      "r15",
      "r2",
      "r4",
      "r6",
      "r7",
      "r8",
      "r9",
    ]);
    // Case-insensitive like upstream's lower(hostname).
    const upper = store.queryEntries({
      context: { ...CTX, host: "MYHOST" },
      modes: ["host"],
    });
    expect(upper).toHaveLength(13);
  });

  it("session matches exactly one session", () => {
    expect(ids(store, ["session"])).toEqual([
      "r1",
      "r10",
      "r11",
      "r13",
      "r14",
      "r15",
      "r3",
      "r4",
      "r6",
      "r7",
      "r8",
      "r9",
    ]);
  });

  it("session-preload degrades to a session match for non-UUID ids", () => {
    expect(ids(store, ["session-preload"])).toEqual(ids(store, ["session"]));
  });

  it("session-preload ORs the session with the pre-start cutoff", () => {
    const entries = store.queryEntries({
      context: { ...CTX, session: SESSION_PRELOAD },
      modes: ["session-preload"],
    });
    // r12 matches by session despite being AFTER the start; rows from any
    // session before T0+45s match by timestamp (incl. sess-B's r2).
    expect(entries.map((e) => e.id).sort()).toEqual([
      "r1",
      "r12",
      "r14",
      "r15",
      "r2",
      "r3",
      "r4",
      "r7",
    ]);
    expect(PRELOAD_START_NS).toBe(at(45));
  });

  it("directory matches cwd exactly", () => {
    expect(ids(store, ["directory"])).toEqual(["r1", "r14"]);
    const withDeleted = store.queryEntries({
      context: CTX,
      modes: ["directory"],
      includeDeleted: true,
    });
    expect(withDeleted.map((e) => e.id).sort()).toEqual(["r1", "r14", "r5"]);
  });

  it("workspace scopes to the VCS root including nested cwds", () => {
    const workspaceIds = ids(store, ["workspace"]);
    // repo + repo/sub rows; excludes elsewhere, the repo-server sibling,
    // and deleted r5.
    expect(workspaceIds).toEqual([
      "r1",
      "r10",
      "r11",
      "r12",
      "r13",
      "r14",
      "r15",
      "r2",
      "r3",
      "r6",
      "r7",
      "r9",
    ]);
  });

  it("workspace falls back to cwd when no VCS root is known", () => {
    const fallback = store.queryEntries({
      context: { session: SESSION_A, cwd: REPO_SUB, host: "myhost" },
      modes: ["workspace"],
    });
    expect(fallback.map((e) => e.id).sort()).toEqual(["r1", "r14"]);
  });

  it("ANDs multiple modes", () => {
    expect(ids(store, ["host", "session"])).toEqual([
      "r1",
      "r10",
      "r11",
      "r13",
      "r14",
      "r15",
      "r4",
      "r6",
      "r7",
      "r8",
      "r9",
    ]);
    expect(ids(store, ["directory", "host"])).toEqual(["r1", "r14"]);
  });

  it("prefix is a case-sensitive command range", () => {
    const git = store.queryEntries({
      context: CTX,
      modes: ["global"],
      prefix: "git",
    });
    expect(git.map((e) => e.id).sort()).toEqual(["r1", "r2"]);
    // "Git" sorts before "git" — the range excludes lowercase commands.
    const capital = store.queryEntries({
      context: CTX,
      modes: ["global"],
      prefix: "Git",
    });
    expect(capital).toHaveLength(0);
  });

  it("applies upstream exit filters", () => {
    const onlyOne = store.queryEntries({
      context: CTX,
      modes: ["global"],
      exit: [1],
    });
    expect(onlyOne.map((e) => e.id)).toEqual(["r6"]);

    const notZero = store.queryEntries({
      context: CTX,
      modes: ["global"],
      excludeExit: [0],
    });
    // exit -1 (unknown sentinel), 1, 2, 3 all survive `exit NOT IN (0)`.
    expect(notZero.map((e) => e.id).sort()).toEqual(["r11", "r13", "r6", "r9"]);

    const failed = store.queryEntries({
      context: CTX,
      modes: ["global"],
      onlyFailed: true,
    });
    // exit != 0 AND exit != -1 → r6(1), r11(3), r13(2); r9(-1) excluded.
    expect(failed.map((e) => e.id).sort()).toEqual(["r11", "r13", "r6"]);
  });

  it("paginates with limit and offset", () => {
    const page = store.queryEntries({
      context: CTX,
      modes: ["global"],
      limit: 3,
      offset: 2,
    });
    expect(page.map((e) => e.id)).toEqual(["r9", "r8", "r6"]);
  });
});

describe("row decoding", () => {
  it("decodes metadata for picker use", () => {
    const store = openStore();
    try {
      const entries = store.queryEntries({ context: CTX, modes: ["global"] });
      const byId = new Map(entries.map((e) => [e.id, e]));

      const git = byId.get("r1");
      expect(git).toMatchObject({
        command: "git status",
        cwd: REPO_SUB,
        session: SESSION_A,
        hostname: "myhost:alice",
        author: "alice",
        exit: 0,
      });
      expect(git?.timestampNs).toBe(at(10));

      // author_kind 2 decodes as agent; blank author falls back to the
      // hostname's user half.
      expect(byId.get("r6")?.authorKind).toBe("agent");
      expect(byId.get("r10")?.author).toBe("myhost"); // colonless origin
      expect(byId.get("r11")?.author).toBe(""); // empty user half
      expect(byId.get("r9")?.durationNs).toBe(-1n);
    } finally {
      store.close();
    }
  });
});

describe("iterateEntries", () => {
  it("streams the same rows queryEntries returns", () => {
    const store = openStore();
    try {
      const streamed = [
        ...store.iterateEntries({ context: CTX, modes: ["global"] }),
      ];
      const materialized = store.queryEntries({
        context: CTX,
        modes: ["global"],
      });
      expect(streamed.map((e) => e.id)).toEqual(materialized.map((e) => e.id));
      expect(streamed).toHaveLength(14);
    } finally {
      store.close();
    }
  });
});

describe("rankCommands", () => {
  const NOW_NS = at(200); // every fixture run is < 6h old → recency 100.

  let store: AtuinHistoryStore;
  beforeEach(() => {
    store = openStore();
  });
  afterEach(() => store.close());

  it("deduplicates command text keeping the newest representative", () => {
    const ranked = store.rankCommands({
      context: CTX,
      modes: ["global"],
      nowNs: NOW_NS,
    });
    const git = ranked.find((r) => r.command === "git status");
    expect(git).toBeDefined();
    expect(git?.runs).toBe(2); // r1 + r2; deleted r5 excluded
    expect(git?.lastTimestampNs).toBe(at(20));
    // The representative is the corpus-wide newest row — even though it
    // belongs to sess-B under a global query.
    expect(git?.representative.id).toBe("r2");
    expect(git?.representative.session).toBe(SESSION_B);
  });

  it("applies the cwd boost to ranking only", () => {
    const boosted = store.rankCommands({
      context: CTX,
      modes: ["global"],
      nowNs: NOW_NS,
    });
    const plain = store.rankCommands({
      context: CTX,
      modes: ["global"],
      nowNs: NOW_NS,
      cwdBoost: 1,
    });
    const indexOf = (list: typeof boosted, cmd: string) =>
      list.findIndex((r) => r.command === cmd);

    // "cwd fav" ran in context.cwd (repoSub); "other fav" did not. Identical
    // stats otherwise, so the 2x boost must reorder them.
    expect(indexOf(boosted, "cwd fav")).toBeLessThan(
      indexOf(boosted, "other fav"),
    );
    expect(indexOf(plain, "other fav")).toBeLessThan(indexOf(plain, "cwd fav"));

    // Same score, no boost effect: scores differ exactly by the boost.
    const boostedFav = boosted[indexOf(boosted, "cwd fav")]!;
    const plainFav = plain[indexOf(plain, "cwd fav")]!;
    expect(boostedFav.score).toBe(plainFav.score * 2);
  });

  it("never lets the boost admit rows a hard filter excluded", () => {
    const ranked = store.rankCommands({
      context: CTX,
      modes: ["directory"], // cwd = repoSub → only r1, r14 (+deleted r5 out)
      nowNs: NOW_NS,
    });
    expect(ranked.map((r) => r.command).sort()).toEqual([
      "cwd fav",
      "git status",
    ]);
    // High-frequency/foreign-cwd commands stay out of the corpus entirely.
    expect(ranked.some((r) => r.command === "preload cmd")).toBe(false);
    expect(ranked.every((r) => r.representative.cwd === REPO_SUB)).toBe(true);
  });

  it("honours limit without capping the corpus scan", () => {
    const stats = store.queryCommandStats({ context: CTX, modes: ["global"] });
    expect(stats).toHaveLength(13); // 13 distinct live commands
    expect(stats.reduce((sum, s) => sum + s.runs, 0)).toBe(14);

    const ranked = store.rankCommands({
      context: CTX,
      modes: ["global"],
      nowNs: NOW_NS,
      limit: 3,
    });
    expect(ranked.map((r) => r.command)).toEqual([
      "git status",
      "cwd fav",
      "preload cmd",
    ]);
  });

  it("excludeAllFailed drops commands whose every run definitively failed", () => {
    // Single-run failures: deploy prod (exit 1), failed cmd (exit 2),
    // empty user cmd (exit 3). "still running" has only the -1 unknown
    // sentinel — unknown is not a failure, so it survives.
    const ranked = store.rankCommands({
      context: CTX,
      modes: ["global"],
      nowNs: NOW_NS,
      excludeAllFailed: true,
    });
    const commands = ranked.map((r) => r.command);
    expect(commands).not.toContain("deploy prod");
    expect(commands).not.toContain("failed cmd");
    expect(commands).not.toContain("empty user cmd");
    expect(commands).toContain("still running");
    expect(commands).toContain("git status");

    // Without the flag the same commands rank normally.
    const all = store.rankCommands({
      context: CTX,
      modes: ["global"],
      nowNs: NOW_NS,
    });
    expect(all.map((r) => r.command)).toContain("failed cmd");
  });
});

describe("excludeAllFailed aggregates", () => {
  it("keeps commands with at least one non-failed run", () => {
    makeHistoryDb(dbPath, [
      row({ id: "m1", command: "mixed cmd", timestamp: at(1), exit: 1 }),
      row({ id: "m2", command: "mixed cmd", timestamp: at(2), exit: 0 }),
      row({ id: "m3", command: "all fail", timestamp: at(3), exit: 137 }),
      row({ id: "m4", command: "all fail", timestamp: at(4), exit: 1 }),
      row({
        id: "m5",
        command: "fail then unknown",
        timestamp: at(5),
        exit: 1,
      }),
      row({
        id: "m6",
        command: "fail then unknown",
        timestamp: at(6),
        exit: -1,
      }),
    ]);
    const result = openAtuinHistoryStore(dbPath);
    if (!result.ok) {
      throw new Error("fixture failed to open");
    }
    const local = result.store;
    try {
      const stats = local.queryCommandStats(
        { context: CTX, modes: ["global"] },
        { excludeAllFailed: true },
      );
      // "mixed cmd" has a success; "fail then unknown" has an unknown-exit
      // run — neither is "every run definitively failed". "all fail" drops.
      expect(stats.map((s) => s.command).sort()).toEqual([
        "fail then unknown",
        "mixed cmd",
      ]);
    } finally {
      local.close();
    }
  });
});

describe("read-only enforcement", () => {
  it("refuses writes through the production opener", () => {
    makeHistoryDb(dbPath, fixtureRows());
    const db = openNodeHistorySqlite(dbPath);
    try {
      expect(() =>
        db.prepare("INSERT INTO history (id) VALUES ('x')").all(),
      ).toThrow();
      expect(() => db.exec("CREATE TABLE nope (id TEXT)")).toThrow();
    } finally {
      db.close();
    }
  });
});

describe("large-history budget", () => {
  /**
   * Documented budget: the corpus-wide queries below must scan all 50k rows
   * and finish in under 10s on CI hardware (observed well under 1s locally).
   * The hard requirement is completeness — `queryCommandStats` must see
   * every row (runs sum to the row count) and `iterateEntries` every entry;
   * nothing may be silently capped. Fixture construction is excluded from
   * the budget.
   */
  const ROWS = 50_000;
  const COMMANDS = 300;
  const BUDGET_MS = 10_000;

  it("scans a 50k-row history within budget without truncation", {
    timeout: 60_000,
  }, () => {
    const rows: HistoryFixtureRow[] = [];
    const cwds = [REPO_SUB, REPO, ELSEWHERE, REPO_SIBLING, join("tmp")];
    const sessions = [SESSION_A, SESSION_B, "sess-C"];
    const hostnames = ["myhost:alice", "otherhost:bob"];
    for (let i = 0; i < ROWS; i += 1) {
      rows.push(
        row({
          id: `bulk-${i}`,
          command: `cmd-${i % COMMANDS}`,
          cwd: cwds[i % cwds.length]!,
          session: sessions[i % sessions.length]!,
          hostname: hostnames[i % hostnames.length]!,
          timestamp: at(1000 + i), // 1ms apart → 50s span
          exit: i % 10 === 0 ? 1 : 0,
        }),
      );
    }
    makeHistoryDb(dbPath, rows);

    const result = openAtuinHistoryStore(dbPath);
    if (!result.ok) {
      throw new Error(
        `large fixture failed to open: ${result.unavailable.detail}`,
      );
    }
    const store = result.store;
    try {
      const start = performance.now();

      expect(store.countEntries()).toBe(ROWS);

      const stats = store.queryCommandStats({
        context: CTX,
        modes: ["global"],
      });
      expect(stats).toHaveLength(COMMANDS);
      // No silent cap: every one of the 50k executions is counted.
      expect(stats.reduce((sum, s) => sum + s.runs, 0)).toBe(ROWS);

      const ranked = store.rankCommands({
        context: CTX,
        modes: ["global"],
        nowNs: at(60_000),
        limit: 100,
      });
      expect(ranked).toHaveLength(100);
      // Every representative is a real row for its own command text.
      expect(ranked.every((r) => r.representative.command === r.command)).toBe(
        true,
      );
      expect(ranked[0]?.representative.id).toMatch(/^bulk-/);

      let streamed = 0;
      for (const _entry of store.iterateEntries({
        context: CTX,
        modes: ["global"],
      })) {
        streamed += 1;
      }
      expect(streamed).toBe(ROWS);

      const elapsed = performance.now() - start;
      expect(elapsed).toBeLessThan(BUDGET_MS);
    } finally {
      store.close();
    }
  });
});
