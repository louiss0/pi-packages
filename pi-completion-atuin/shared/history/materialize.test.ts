import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AtuinKey } from "../crypto/key";
import {
  encryptSync,
  packEncryptedData,
  recordImplicitAssertion,
} from "../crypto/envelope";
import {
  createNodeRecordsStoreDeps,
  openRecordsStore,
  type RecordsStore,
  type StoreRecordInsert,
} from "../records/store";
import { createNodeMetaDeps, openMetaStore, type MetaDb } from "../state/meta";
import {
  createHistoryMaterializer,
  createPendingTrackingStore,
  PendingHistoryRecords,
} from "./materialize";
import {
  AUTHOR_KIND_USER,
  serializeHistoryCreateRecord,
  serializeHistoryDeleteRecord,
  type HistoryRecordFields,
} from "./record";
import {
  createNodeHistoryWriterDeps,
  openHistoryWriteStore,
  type HistoryWriteStore,
} from "./writer";

const KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(0x42));
const WRONG_KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(0x24));
const HOST = "00000000-0000-7000-8000-0000000000aa";

let dir: string;
let meta: MetaDb;
let records: RecordsStore;
let history: HistoryWriteStore;
let pending: PendingHistoryRecords;

let recordCounter = 0;
function recordId(): string {
  recordCounter += 1;
  return `00000000-0000-7000-8000-${String(recordCounter).padStart(12, "0")}`;
}

const FIELDS: HistoryRecordFields = {
  id: "0123456789abcdef0123456789abcdef",
  timestampNs: 1_700_000_000_000_000_000n,
  durationNs: 1_500_000n,
  exit: 0,
  command: "git status",
  cwd: "/work/project",
  session: "session-1",
  cmdOrigin: "myhost:alice",
  author: "alice",
  shell: "bash",
  authorKind: AUTHOR_KIND_USER,
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-materialize-"));
  meta = openMetaStore(join(dir, "meta.db"), createNodeMetaDeps());
  records = openRecordsStore(
    join(dir, "records.db"),
    createNodeRecordsStoreDeps(),
  );
  history = openHistoryWriteStore(
    join(dir, "history.db"),
    createNodeHistoryWriterDeps(),
  );
  pending = new PendingHistoryRecords(meta);
});

afterEach(() => {
  history.close();
  records.close();
  meta.close();
  rmSync(dir, { recursive: true, force: true });
});

function materializer(key: AtuinKey = KEY) {
  return createHistoryMaterializer({ records, history, pending, key });
}

/** Push an encrypted history-tag record exactly like the recorder does. */
function pushHistoryRecord(
  payload: Uint8Array,
  key: AtuinKey = KEY,
  idx = 0,
): string {
  const id = recordId();
  const encrypted = encryptSync(
    payload,
    key,
    recordImplicitAssertion({
      id,
      idx,
      version: "v2",
      tag: "history",
      host: HOST,
    }),
  );
  const packed = packEncryptedData(encrypted);
  const row: StoreRecordInsert = {
    id,
    idx,
    host: HOST,
    tag: "history",
    timestampNs: 1_700_000_000_000_000_000n + BigInt(idx),
    version: "v2",
    data: packed.data,
    cek: packed.cek,
  };
  records.pushUnique(row);
  return id;
}

function plaintextRows(): Record<string, unknown>[] {
  const db = new DatabaseSync(join(dir, "history.db"), {
    readOnly: true,
    readBigInts: true,
  });
  try {
    return db
      .prepare("SELECT * FROM history ORDER BY timestamp")
      .all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

describe("PendingHistoryRecords", () => {
  it("add/list/remove round-trips through meta.db", () => {
    pending.add(["a", "b", "a"]);
    expect(pending.list()).toEqual(["a", "b"]);
    pending.remove(["a"]);
    expect(pending.list()).toEqual(["b"]);
    pending.clear();
    expect(pending.list()).toEqual([]);
  });
});

describe("createPendingTrackingStore", () => {
  it("tracks history-tag pushes but not other tags", () => {
    const tracked = createPendingTrackingStore(records, pending);
    const historyId = recordId();
    const kvId = recordId();
    const encrypted = encryptSync(
      new Uint8Array([1]),
      KEY,
      recordImplicitAssertion({
        id: historyId,
        idx: 0,
        version: "v2",
        tag: "history",
        host: HOST,
      }),
    );
    const packed = packEncryptedData(encrypted);
    tracked.pushUnique({
      id: historyId,
      idx: 0,
      host: HOST,
      tag: "history",
      timestampNs: 1n,
      version: "v2",
      data: packed.data,
      cek: packed.cek,
    });
    tracked.pushUnique({
      id: kvId,
      idx: 0,
      host: HOST,
      tag: "kv",
      timestampNs: 1n,
      version: "v0",
      data: new Uint8Array([9]),
      cek: new Uint8Array(0),
    });
    expect(pending.list()).toEqual([historyId]);
  });
});

describe("createHistoryMaterializer", () => {
  it("materializes a create record into a plaintext row", async () => {
    const id = pushHistoryRecord(serializeHistoryCreateRecord(FIELDS));
    pending.add([id]);
    const result = await materializer().materializeIds([id]);
    expect(result).toEqual({ applied: 1, skipped: 0 });
    const rows = plaintextRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["id"]).toBe(FIELDS.id);
    expect(rows[0]?.["command"]).toBe("git status");
    expect(pending.list()).toEqual([]);
  });

  it("a delete record removes the plaintext row (tombstone)", async () => {
    // Local plaintext exists; the remote delete must remove it.
    history.insertOrIgnore({
      id: FIELDS.id,
      timestampNs: FIELDS.timestampNs,
      durationNs: FIELDS.durationNs,
      exit: FIELDS.exit,
      command: FIELDS.command,
      cwd: FIELDS.cwd,
      session: FIELDS.session,
      cmdOrigin: FIELDS.cmdOrigin,
      author: FIELDS.author,
      shell: FIELDS.shell,
      authorKind: FIELDS.authorKind,
    });
    expect(plaintextRows()).toHaveLength(1);

    const delId = pushHistoryRecord(serializeHistoryDeleteRecord(FIELDS.id));
    pending.add([delId]);
    const result = await materializer().materializeIds([delId]);
    expect(result.applied).toBe(1);
    expect(plaintextRows()).toHaveLength(0);
    expect(pending.list()).toEqual([]);
  });

  it("a tombstone wins over a create for the same history id in one batch", async () => {
    // Cross-host (host, idx) ordering is not causal: a delete record can
    // legitimately apply BEFORE the create it supersedes (e.g. host A's
    // tombstone sorts ahead of host B's create). The tombstone must win —
    // the row must not resurrect (#64: deleted rows never reappear).
    const createId = pushHistoryRecord(
      serializeHistoryCreateRecord(FIELDS),
      KEY,
      1,
    );
    const delId = pushHistoryRecord(
      serializeHistoryDeleteRecord(FIELDS.id),
      KEY,
      0,
    );
    pending.add([createId, delId]);

    // Apply in the dangerous order: delete first, create second.
    const result = await materializer().materializeIds([delId, createId]);
    expect(plaintextRows()).toHaveLength(0);
    expect(pending.list()).toEqual([]);
    // Both records were processed; only the tombstone counted as applied.
    expect(result.applied + result.skipped).toBe(2);
  });

  it("reconcilePending replays crash-orphaned records in (host, idx) order", async () => {
    // Simulate crash: records pushed (tracked) but never materialized.
    const tracked = createPendingTrackingStore(records, pending);
    const mk = (command: string, idx: number): string => {
      const id = recordId();
      const encrypted = encryptSync(
        serializeHistoryCreateRecord({
          ...FIELDS,
          id: recordId().replaceAll("-", ""),
          command,
        }),
        KEY,
        recordImplicitAssertion({
          id,
          idx,
          version: "v2",
          tag: "history",
          host: HOST,
        }),
      );
      const packed = packEncryptedData(encrypted);
      tracked.pushUnique({
        id,
        idx,
        host: HOST,
        tag: "history",
        timestampNs: 1_700_000_000_000_000_000n + BigInt(idx),
        version: "v2",
        data: packed.data,
        cek: packed.cek,
      });
      return id;
    };
    mk("first", 0);
    mk("second", 1);
    expect(pending.list()).toHaveLength(2);

    const result = await materializer().reconcilePending();
    expect(result.applied).toBe(2);
    expect(plaintextRows().map((r) => r["command"])).toEqual([
      "first",
      "second",
    ]);
    expect(pending.list()).toEqual([]);
  });

  it("skips undecodable records without blocking the rest", async () => {
    const badId = pushHistoryRecord(new Uint8Array([0xcc, 0x09]), WRONG_KEY, 0);
    const goodId = pushHistoryRecord(
      serializeHistoryCreateRecord(FIELDS),
      KEY,
      1,
    );
    pending.add([badId, goodId]);
    const result = await materializer().materializeIds([badId, goodId]);
    expect(result.applied).toBe(1);
    expect(result.skipped).toBe(1);
    expect(plaintextRows()).toHaveLength(1);
    expect(pending.list()).toEqual([]);
  });

  it("drops pending ids whose records are absent", async () => {
    pending.add([recordId()]);
    const result = await materializer().materializeIds(pending.list());
    expect(result).toEqual({ applied: 0, skipped: 1 });
    expect(pending.list()).toEqual([]);
  });
});
