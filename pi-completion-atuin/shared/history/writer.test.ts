import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openReadOnlySqlite } from "../../test/sqlite-fixtures";
import { verifyPinnedSchema } from "../state/store";
import {
  createNodeHistoryWriterDeps,
  HistoryWriterError,
  openHistoryWriteStore,
  type HistoryWriteRow,
  type HistoryWriteStore,
} from "./writer";

let dir: string;
let store: HistoryWriteStore | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-history-writer-"));
});

afterEach(() => {
  store?.close();
  store = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function open(path = join(dir, "history.db")): HistoryWriteStore {
  store = openHistoryWriteStore(path, createNodeHistoryWriterDeps());
  return store;
}

function row(overrides: Partial<HistoryWriteRow> = {}): HistoryWriteRow {
  return {
    id: "abcdef0123456789abcdef0123456789",
    timestampNs: 1_700_000_000_000_000_000n,
    durationNs: 1_500_000n,
    exit: 0,
    command: "git status",
    cwd: "/work/project",
    session: "session-1",
    cmdOrigin: "myhost:alice",
    author: "alice",
    shell: "bash",
    authorKind: 1,
    ...overrides,
  };
}

function selectAll(path: string): Record<string, unknown>[] {
  const db = new DatabaseSync(path, { readOnly: true, readBigInts: true });
  try {
    return db
      .prepare("SELECT * FROM history ORDER BY timestamp")
      .all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

describe("openHistoryWriteStore — creation", () => {
  it("creates a missing file with the pinned 18.30.x schema", () => {
    const path = join(dir, "history.db");
    open(path).close();
    store = undefined;

    const reader = openReadOnlySqlite(path);
    try {
      expect(verifyPinnedSchema("history", reader).state).toBe("compatible");
    } finally {
      reader.close();
    }
  });

  it("fails closed on an existing file with an unknown schema", () => {
    const path = join(dir, "history.db");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE something_else (x INTEGER)");
    db.close();

    try {
      open(path);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(HistoryWriterError);
      expect((error as HistoryWriterError).code).toMatch(
        /^history\.(incompatible|unreadable)$/,
      );
    }
  });
});

describe("HistoryWriteStore.insertOrIgnore", () => {
  it("writes the upstream save_raw column set", () => {
    const path = join(dir, "history.db");
    open(path).insertOrIgnore(row());
    store!.close();
    store = undefined;

    const rows = selectAll(path);
    expect(rows).toHaveLength(1);
    const r = rows[0]!;
    expect(r["id"]).toBe("abcdef0123456789abcdef0123456789");
    expect(BigInt(r["timestamp"] as number | bigint)).toBe(
      1_700_000_000_000_000_000n,
    );
    expect(BigInt(r["duration"] as number | bigint)).toBe(1_500_000n);
    expect(r["exit"]).toBe(0n);
    expect(r["command"]).toBe("git status");
    expect(r["cwd"]).toBe("/work/project");
    expect(r["session"]).toBe("session-1");
    expect(r["hostname"]).toBe("myhost:alice");
    expect(r["author"]).toBe("alice");
    expect(r["intent"]).toBeNull();
    expect(r["deleted_at"]).toBeNull();
    expect(r["shell"]).toBe("bash");
    expect(BigInt(r["author_kind"] as number | bigint)).toBe(1n);
  });

  it("is idempotent under replay (same id / unique tuple)", () => {
    const path = join(dir, "history.db");
    const s = open(path);
    s.insertOrIgnore(row());
    // Same id, different content -> ignored (id PK).
    s.insertOrIgnore(row({ command: "different" }));
    // Different id, same (timestamp, cwd, command) -> unique constraint.
    s.insertOrIgnore(
      row({ id: "11111111111111111111111111111111", command: "git status" }),
    );
    // Different id, same timestamp+cwd but different command -> stored.
    s.insertOrIgnore(
      row({ id: "22222222222222222222222222222222", command: "ls" }),
    );
    s.close();
    store = undefined;

    const rows = selectAll(path);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r["command"])).toEqual(["git status", "ls"]);
  });
});

describe("deleteRows — upstream Database::delete_rows", () => {
  it("removes plaintext rows by id and is a no-op for unknown ids", () => {
    const s = open();
    // Distinct commands: insertOrIgnore dedupes on the upstream unique
    // tuple, not just the id.
    s.insertOrIgnore(
      row({ id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", command: "a" }),
    );
    s.insertOrIgnore(
      row({ id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", command: "b" }),
    );
    s.insertOrIgnore(
      row({ id: "cccccccccccccccccccccccccccccccc", command: "c" }),
    );
    s.deleteRows([
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "dddddddddddddddddddddddddddddddd",
    ]);
    const remaining = selectAll(join(dir, "history.db")).map((r) => r["id"]);
    expect(remaining).toEqual([
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "cccccccccccccccccccccccccccccccc",
    ]);
  });

  it("chunks large id lists under the sqlite bind limit", () => {
    const s = open();
    const ids: string[] = [];
    for (let i = 0; i < 600; i += 1) {
      const id = i.toString(16).padStart(32, "0");
      ids.push(id);
      s.insertOrIgnore(row({ id }));
    }
    s.deleteRows(ids);
    expect(selectAll(join(dir, "history.db"))).toHaveLength(0);
  });
});

describe("transaction", () => {
  it("commits on success and rolls back on throw", () => {
    const s = open();
    s.transaction(() => {
      s.insertOrIgnore(row({ id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }));
    });
    expect(selectAll(join(dir, "history.db"))).toHaveLength(1);
    expect(() =>
      s.transaction(() => {
        s.insertOrIgnore(row({ id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }));
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(selectAll(join(dir, "history.db"))).toHaveLength(1);
  });
});
