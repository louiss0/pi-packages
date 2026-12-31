import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";

import { openReadOnlySqlite } from "../../test/sqlite-fixtures";
import { AtuinKey } from "../crypto/key";
import { encryptSync, packEncryptedData } from "../crypto/envelope";
import { verifyPinnedSchema } from "../state/store";
import {
  createNodeRecordsStoreDeps,
  openRecordsStore,
  RecordsStoreError,
  type RecordSeriesKey,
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

// ---------------------------------------------------------------------------
// Sync read/write surface (upstream SqliteStore::status/next/first_gap/
// count_in/push_batch)
// ---------------------------------------------------------------------------

const HOST = "00000000-0000-7000-8000-0000000000aa";
const HOST2 = "00000000-0000-7000-8000-0000000000bb";
const SERIES: RecordSeriesKey = { hostId: HOST, tag: "history" };

function syncRow(
  id: string,
  idx: number,
  overrides: Partial<StoreRecordInsert> = {},
): StoreRecordInsert {
  return {
    id,
    idx,
    host: HOST,
    tag: "history",
    timestampNs: 1_700_000_000_000_000_000n + BigInt(idx),
    version: "v2",
    data: new Uint8Array(160).fill(idx + 1),
    cek: new Uint8Array(129).fill(9),
    ...overrides,
  };
}

/** A store row holding real packed `EncryptedBytes` for `tag`. */
function encryptedRow(
  id: string,
  idx: number,
  tag: string,
  plaintext = new TextEncoder().encode(`payload-${idx}`),
): StoreRecordInsert {
  const key = AtuinKey.fromBytes(new Uint8Array(32).fill(7));
  const encrypted = encryptSync(plaintext, key);
  const packed = packEncryptedData(encrypted);
  return syncRow(id, idx, { tag, data: packed.data, cek: packed.cek });
}

describe("RecordsStore.status", () => {
  it("reports MAX(idx) per (host, tag) across all series", () => {
    const s = open();
    s.pushBatchRows([
      syncRow("00000000-0000-7000-8000-000000000001", 0),
      syncRow("00000000-0000-7000-8000-000000000002", 3),
      syncRow("00000000-0000-7000-8000-000000000003", 1, { tag: "kv" }),
      syncRow("00000000-0000-7000-8000-000000000004", 7, { host: HOST2 }),
      syncRow("00000000-0000-7000-8000-000000000005", 2, {
        host: HOST2,
        tag: "unknown-future-tag",
      }),
    ]);
    expect(s.status()).toEqual({
      hosts: {
        [HOST]: { history: 3, kv: 1 },
        [HOST2]: { history: 7, "unknown-future-tag": 2 },
      },
    });
  });

  it("returns an empty index for an empty store", () => {
    expect(open().status()).toEqual({ hosts: {} });
  });
});

describe("RecordsStore.next", () => {
  it("returns idx >= from ascending, capped by limit, decoded to wire form", () => {
    const s = open();
    s.pushBatchRows([
      encryptedRow("00000000-0000-7000-8000-000000000011", 0, "history"),
      encryptedRow("00000000-0000-7000-8000-000000000012", 1, "history"),
      encryptedRow("00000000-0000-7000-8000-000000000013", 2, "history"),
      encryptedRow("00000000-0000-7000-8000-000000000014", 0, "kv"),
    ]);
    const page = s.next(SERIES, 1, 10);
    expect(page.map((r) => r.idx)).toEqual([1, 2]);
    expect(page[0]!.hostId).toBe(HOST);
    expect(page[0]!.tag).toBe("history");
    expect(page[0]!.timestampNs).toBe(1_700_000_000_000_000_001n);
    // Packed bytes decode back to the canonical wire strings.
    expect(page[0]!.data.raw.startsWith("v4.local.")).toBe(true);
    expect(page[0]!.data.cek.startsWith('{"wpk":"k4.local-wrap.pie.')).toBe(
      true,
    );
    // A different series is unaffected.
    expect(s.next({ hostId: HOST, tag: "kv" }, 0, 10)).toHaveLength(1);
    expect(s.next(SERIES, 5, 10)).toEqual([]);
  });

  it("decodes plaintext (packfile) rows as UTF-8 strings", () => {
    const s = open();
    const manifest = JSON.stringify({ start: 0, end: 4 });
    s.pushBatchRows([
      syncRow("00000000-0000-7000-8000-000000000021", 0, {
        tag: "packfile",
        data: new TextEncoder().encode(manifest),
        cek: new Uint8Array(0),
      }),
    ]);
    const page = s.next({ hostId: HOST, tag: "packfile" }, 0, 10);
    expect(page).toHaveLength(1);
    expect(page[0]!.data).toEqual({ raw: manifest, cek: "" });
  });

  it("reads legacy TEXT rows verbatim (pre-packed storage form)", () => {
    const s = open();
    const path = join(dir, "records.db");
    // Insert a row the way pre-packed-storage Atuin wrote it: the wire
    // strings as TEXT, not packed bytes.
    const rawDb = new DatabaseSync(path);
    rawDb
      .prepare(
        `INSERT INTO store(id, idx, host, tag, timestamp, version, data, cek)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "00000000-0000-7000-8000-000000000031",
        0,
        HOST,
        "history",
        1_700_000_000_000_000_000n,
        "v1",
        "v4.local.legacytoken",
        '{"wpk":"w","kid":"k"}',
      );
    rawDb.close();

    const page = s.next(SERIES, 0, 10);
    expect(page).toHaveLength(1);
    expect(page[0]!.data).toEqual({
      raw: "v4.local.legacytoken",
      cek: '{"wpk":"w","kid":"k"}',
    });
    expect(page[0]!.version).toBe("v1");
  });
});

describe("RecordsStore.firstGap / countIn", () => {
  it("finds interior holes and the frontier", () => {
    const s = open();
    s.pushBatchRows([
      syncRow("00000000-0000-7000-8000-000000000041", 0),
      syncRow("00000000-0000-7000-8000-000000000042", 1),
      syncRow("00000000-0000-7000-8000-000000000043", 5),
    ]);
    expect(s.firstGap(SERIES, 0)).toBe(2);
    expect(s.firstGap(SERIES, 2)).toBe(2);
    expect(s.firstGap(SERIES, 3)).toBe(3);
    expect(s.firstGap(SERIES, 6)).toBe(6);
    // Dense prefix: frontier is head+1.
    const dense = { hostId: HOST2, tag: "history" };
    s.pushBatchRows([
      syncRow("00000000-0000-7000-8000-000000000044", 0, { host: HOST2 }),
      syncRow("00000000-0000-7000-8000-000000000045", 1, { host: HOST2 }),
    ]);
    expect(s.firstGap(dense, 0)).toBe(2);
  });

  it("counts records in [start, end)", () => {
    const s = open();
    s.pushBatchRows([
      syncRow("00000000-0000-7000-8000-000000000051", 0),
      syncRow("00000000-0000-7000-8000-000000000052", 1),
      syncRow("00000000-0000-7000-8000-000000000053", 2),
      syncRow("00000000-0000-7000-8000-000000000054", 3),
    ]);
    expect(s.countIn(SERIES, 0, 4)).toBe(4);
    expect(s.countIn(SERIES, 1, 3)).toBe(2);
    expect(s.countIn(SERIES, 4, 9)).toBe(0);
  });
});

describe("RecordsStore.pushBatchRows", () => {
  it("inserts every row or none, deduping ids and claimed slots", () => {
    const s = open();
    const rows = [
      syncRow("00000000-0000-7000-8000-000000000061", 0),
      syncRow("00000000-0000-7000-8000-000000000062", 1),
      // duplicate id inside the batch -> silently skipped
      syncRow("00000000-0000-7000-8000-000000000061", 9),
    ];
    s.pushBatchRows(rows);
    expect(s.next(SERIES, 0, 20).map((r) => r.idx)).toEqual([0, 1]);

    // Re-pushing the same batch is a no-op.
    s.pushBatchRows(rows);
    expect(s.next(SERIES, 0, 20)).toHaveLength(2);

    // A slot claimed by another id is skipped, the rest still land.
    s.pushBatchRows([
      syncRow("00000000-0000-7000-8000-000000000063", 1), // idx 1 taken
      syncRow("00000000-0000-7000-8000-000000000064", 2),
    ]);
    expect(s.next(SERIES, 0, 20).map((r) => r.idx)).toEqual([0, 1, 2]);
    expect(s.lastIdx(HOST, "history")).toBe(2);
  });

  it("rolls the whole batch back when a row cannot be written", () => {
    const s = open();
    s.pushBatchRows([syncRow("00000000-0000-7000-8000-000000000071", 0)]);
    // `INSERT OR IGNORE` skips constraint violations (that is upstream
    // semantics), so the failure has to come from an unbindable parameter
    // inside the transaction — the earlier row must roll back with it.
    const bad = syncRow("00000000-0000-7000-8000-000000000072", 1);
    // @ts-expect-error — deliberately unbindable for the rollback path
    bad.data = { not: "bytes" };
    expect(() =>
      s.pushBatchRows([
        syncRow("00000000-0000-7000-8000-000000000073", 1),
        bad,
      ]),
    ).toThrow();
    expect(s.next(SERIES, 0, 20).map((r) => r.idx)).toEqual([0]);
  });
});

describe("get", () => {
  it("returns the stored record by id and undefined for unknown ids", () => {
    const s = open();
    s.pushUnique(row("aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa", 0));
    const found = s.get("aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa");
    expect(found?.tag).toBe("history");
    expect(found?.idx).toBe(0);
    expect(s.get("bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb")).toBeUndefined();
  });
});
