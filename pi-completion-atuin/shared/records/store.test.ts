import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";

import { openReadOnlySqlite } from "../../test/sqlite-fixtures";
import { verifyPinnedSchema } from "../state/store";
import {
  createNodeRecordsStoreDeps,
  openRecordsStore,
  RecordsStoreError,
  type RecordsStore,
  type StoreRecordInsert,
} from "./store";

let dir: string;
let store: RecordsStore | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-records-"));
});

afterEach(() => {
  store?.close();
  store = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function open(path = join(dir, "records.db")): RecordsStore {
  store = openRecordsStore(path, createNodeRecordsStoreDeps());
  return store;
}

function row(id: string, idx: number, tag = "history"): StoreRecordInsert {
  return {
    id,
    idx,
    host: "00000000-0000-7000-8000-0000000000aa",
    tag,
    timestampNs: 1_700_000_000_000_000_000n,
    version: "v2",
    data: new Uint8Array([1, 2, 3]),
    cek: new Uint8Array(129).fill(9),
  };
}

describe("openRecordsStore — creation", () => {
  it("creates a missing file with the pinned 18.30.x schema", () => {
    const path = join(dir, "records.db");
    open(path);
    store!.close();
    store = undefined;

    const reader = openReadOnlySqlite(path);
    try {
      const verdict = verifyPinnedSchema("records", reader);
      expect(verdict.state).toBe("compatible");
    } finally {
      reader.close();
    }
  });

  it("fails closed on an existing file with an unknown schema", () => {
    const path = join(dir, "records.db");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE something_else (x INTEGER)");
    db.close();

    expect(() => open(path)).toThrowError(RecordsStoreError);
    try {
      open(path);
    } catch (error) {
      expect((error as RecordsStoreError).code).toMatch(
        /^records\.(incompatible|unreadable)$/,
      );
    }
  });

  it("reopens a store it created (pin verification passes)", () => {
    const path = join(dir, "records.db");
    open(path).close();
    store = undefined;
    open(path); // must not throw
    expect(store!.lastIdx("h", "history")).toBeUndefined();
  });
});

describe("RecordsStore.pushUnique / lastIdx", () => {
  it("appends series rows and reports the tail idx", () => {
    const s = open();
    expect(s.pushUnique(row("id-1", 0))).toBe(true);
    expect(s.lastIdx("00000000-0000-7000-8000-0000000000aa", "history")).toBe(
      0,
    );
    expect(s.pushUnique(row("id-2", 1))).toBe(true);
    expect(s.lastIdx("00000000-0000-7000-8000-0000000000aa", "history")).toBe(
      1,
    );
  });

  it("scopes idx series per (host, tag)", () => {
    const s = open();
    const a = row("id-a", 0);
    s.pushUnique(a);
    const other = { ...a, id: "id-b", host: "other-host" };
    expect(s.pushUnique(other)).toBe(true);
    expect(s.lastIdx("other-host", "history")).toBe(0);
    const otherTag = { ...a, id: "id-c", tag: "packfile" };
    expect(s.pushUnique(otherTag)).toBe(true);
    expect(s.lastIdx(a.host, "packfile")).toBe(0);
    expect(s.lastIdx(a.host, "history")).toBe(0);
  });

  it("treats a re-push of the same id as idempotent success", () => {
    const s = open();
    const r = row("same-id", 0);
    expect(s.pushUnique(r)).toBe(true);
    // Same id re-pushed (e.g. retry after a crash): still true.
    expect(s.pushUnique({ ...r, data: new Uint8Array([9]) })).toBe(true);
    expect(s.lastIdx(r.host, "history")).toBe(0);
  });

  it("returns false when a different id claims the (host, tag, idx) slot", () => {
    const s = open();
    expect(s.pushUnique(row("first", 0))).toBe(true);
    // Racer computed the same idx=0 with a different id -> conflict -> false.
    expect(s.pushUnique(row("second", 0))).toBe(false);
    // Caller retries with idx = last+1.
    expect(s.pushUnique(row("second", 1))).toBe(true);
  });
});
