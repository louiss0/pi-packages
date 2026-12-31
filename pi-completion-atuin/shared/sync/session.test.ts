import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { SyncApiClient, SyncRecordsEndpoint } from "./client";
import { AtuinKey } from "../crypto/key";
import {
  decryptSync,
  encryptSync,
  packEncryptedData,
  recordImplicitAssertion,
} from "../crypto/envelope";
import { isPlaintextRecordTag } from "../records/tag";
import {
  createNodeRecordsStoreDeps,
  openRecordsStore,
  type RecordSeriesKey,
  type RecordStatusIndex,
  type RecordsStore,
  type StoreRecordInsert,
} from "../records/store";
import type { JsonValue } from "./json";
import {
  createSyncSession,
  type SyncPackfileHooks,
  type SyncSession,
  type SyncSessionOptions,
} from "./session";
import { CAP_PACKFILE, CAP_PAGE_SIZE, type SyncRecord } from "./wire";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const utf8 = new TextEncoder();
const utf8Decode = new TextDecoder();

const KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(0x42));
const WRONG_KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(0x24));
const HOST = "00000000-0000-7000-8000-0000000000aa";
const HOST2 = "00000000-0000-7000-8000-0000000000bb";

let recordCounter = 0;
function recordId(): string {
  recordCounter += 1;
  return `00000000-0000-7000-8000-${String(recordCounter).padStart(12, "0")}`;
}

/**
 * A wire record exactly as the server would serve it: encrypted tags get a
 * real PASETO envelope with the implicit assertion bound; `packfile` gets
 * opaque plaintext strings.
 */
function makeWireRecord(
  key: AtuinKey,
  hostId: string,
  tag: string,
  idx: number,
  plaintext: string,
): SyncRecord {
  const id = recordId();
  const version = "v2";
  const data = isPlaintextRecordTag(tag)
    ? { raw: plaintext, cek: "" }
    : encryptSync(
        utf8.encode(plaintext),
        key,
        recordImplicitAssertion({ id, idx, version, tag, host: hostId }),
      );
  return {
    id,
    idx,
    hostId,
    timestampNs: 1_700_000_000_000_000_000n + BigInt(idx),
    version,
    tag,
    data,
  };
}

/** Mirror of the session's private `wireRecordToStoreInsert`. */
function storeRowFromRecord(record: SyncRecord): StoreRecordInsert {
  const base = {
    id: record.id,
    idx: record.idx,
    host: record.hostId,
    tag: record.tag,
    timestampNs: record.timestampNs,
    version: record.version,
  };
  if (isPlaintextRecordTag(record.tag)) {
    return {
      ...base,
      data: utf8.encode(record.data.raw),
      cek: utf8.encode(record.data.cek),
    };
  }
  const packed = packEncryptedData(record.data);
  return { ...base, data: packed.data, cek: packed.cek };
}

// ---------------------------------------------------------------------------
// In-memory sync server implementing SyncApiClient
// ---------------------------------------------------------------------------

class FakeSyncServer implements SyncApiClient {
  private readonly series = new Map<string, Map<string, SyncRecord>>();
  readonly postedBatches: SyncRecord[][] = [];
  readonly pageCalls: {
    hostId: string;
    tag: string;
    start: number;
    count: number;
  }[] = [];
  /** When true, `fetchPage` rejects like a transport failure. */
  failPages = false;
  /** `start` values whose page comes back one record short. */
  readonly shortPages = new Set<number>();

  constructor(private readonly capabilities: Record<string, JsonValue> = {}) {}

  private static seriesKey(hostId: string, tag: string): string {
    return JSON.stringify([hostId, tag]);
  }

  add(record: SyncRecord): void {
    const key = FakeSyncServer.seriesKey(record.hostId, record.tag);
    let bucket = this.series.get(key);
    if (bucket === undefined) {
      bucket = new Map();
      this.series.set(key, bucket);
    }
    bucket.set(record.id, record);
  }

  private sorted(hostId: string, tag: string): SyncRecord[] {
    const bucket = this.series.get(FakeSyncServer.seriesKey(hostId, tag));
    if (bucket === undefined) return [];
    return [...bucket.values()].sort(
      (a, b) => a.idx - b.idx || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }

  recordStatus(): Promise<RecordStatusIndex> {
    const hosts: Record<string, Record<string, number>> = {};
    for (const key of this.series.keys()) {
      const [hostId, tag] = JSON.parse(key) as [string, string];
      const records = this.sorted(hostId, tag);
      const last = records[records.length - 1];
      if (last !== undefined) {
        (hosts[hostId] ??= {})[tag] = last.idx;
      }
    }
    return Promise.resolve({ hosts });
  }

  records(series: RecordSeriesKey): SyncRecordsEndpoint {
    return {
      firstFrom: (start) =>
        Promise.resolve(
          this.sorted(series.hostId, series.tag).find((r) => r.idx >= start),
        ),
      fetchPage: (start, count) => {
        this.pageCalls.push({
          hostId: series.hostId,
          tag: series.tag,
          start,
          count,
        });
        if (this.failPages) {
          return Promise.reject(new Error("connection reset by peer"));
        }
        const width =
          this.shortPages.has(start) && count > 1 ? count - 1 : count;
        return Promise.resolve(
          this.sorted(series.hostId, series.tag)
            .filter((r) => r.idx >= start)
            .slice(0, width),
        );
      },
    };
  }

  postRecords(records: SyncRecord[]): Promise<void> {
    this.postedBatches.push([...records]);
    for (const record of records) this.add(record);
    return Promise.resolve();
  }

  getServerCapability(name: string): Promise<JsonValue | undefined> {
    return Promise.resolve(this.capabilities[name]);
  }

  downloadPackfile(): Promise<Uint8Array> {
    return Promise.reject(new Error("no packfile blobs in this fake"));
  }

  uploadPackfile(): Promise<void> {
    return Promise.reject(new Error("no packfile uploads in this fake"));
  }
}

// ---------------------------------------------------------------------------
// Session fixture
// ---------------------------------------------------------------------------

let dir: string;
let store: RecordsStore;
let server: FakeSyncServer;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-sync-session-"));
  store = openRecordsStore(
    join(dir, "records.db"),
    createNodeRecordsStoreDeps(),
  );
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function mkSession(overrides: Partial<SyncSessionOptions> = {}): SyncSession {
  return createSyncSession({ client: server, store, ...overrides });
}

function pushLocal(records: SyncRecord[]): void {
  store.pushBatchRows(records.map(storeRowFromRecord));
}

function decryptStored(record: {
  id: string;
  idx: number;
  hostId: string;
  version: string;
  tag: string;
  data: { raw: string; cek: string };
}): string {
  const plaintext = decryptSync(
    record.data,
    KEY,
    recordImplicitAssertion({
      id: record.id,
      idx: record.idx,
      version: record.version,
      tag: record.tag,
      host: record.hostId,
    }),
  );
  return utf8Decode.decode(plaintext);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("sync() — upload", () => {
  it("uploads local-only records and reports the count", async () => {
    server = new FakeSyncServer();
    const records = [0, 1, 2].map((i) =>
      makeWireRecord(KEY, HOST, "history", i, `payload-${i}`),
    );
    pushLocal(records);

    const result = await mkSession().keyed(KEY).sync();

    expect(result.uploaded).toBe(3);
    expect(result.downloaded).toEqual([]);
    expect(server.postedBatches.flat().map((r) => r.idx)).toEqual([0, 1, 2]);
    const status = await server.recordStatus();
    expect(status.hosts[HOST]!["history"]).toBe(2);
  });

  it("uploads only the tail the remote lacks", async () => {
    server = new FakeSyncServer();
    const all = [0, 1, 2, 3].map((i) =>
      makeWireRecord(KEY, HOST, "history", i, `p${i}`),
    );
    server.add(all[0]!);
    server.add(all[1]!);
    pushLocal(all);

    const result = await mkSession().keyed(KEY).sync();

    expect(result.uploaded).toBe(2);
    expect(server.postedBatches.flat().map((r) => r.idx)).toEqual([2, 3]);
  });

  it("pages uploads by the negotiated page size", async () => {
    server = new FakeSyncServer({
      [CAP_PAGE_SIZE]: { version: 1, page_size: 2 },
    });
    pushLocal(
      [0, 1, 2, 3, 4].map((i) =>
        makeWireRecord(KEY, HOST, "history", i, `p${i}`),
      ),
    );

    const result = await mkSession().keyed(KEY).sync();

    expect(result.uploaded).toBe(5);
    expect(server.postedBatches.map((batch) => batch.length)).toEqual([
      2, 2, 1,
    ]);
  });
});

describe("sync() — download", () => {
  it("downloads remote-only records into the local store", async () => {
    server = new FakeSyncServer();
    const records = [0, 1, 2].map((i) =>
      makeWireRecord(KEY, HOST, "history", i, `payload-${i}`),
    );
    for (const record of records) server.add(record);

    const result = await mkSession().keyed(KEY).sync();

    expect(result.uploaded).toBe(0);
    expect(result.downloaded).toEqual(records.map((r) => r.id));
    expect(store.status().hosts[HOST]!["history"]).toBe(2);
    // The stored rows decode back to decryptable wire records.
    const page = store.next({ hostId: HOST, tag: "history" }, 0, 10);
    expect(page).toHaveLength(3);
    expect(decryptStored(page[1]!)).toBe("payload-1");
  });

  it("applies upload and download ops across series", async () => {
    server = new FakeSyncServer();
    const upload = [0, 1].map((i) =>
      makeWireRecord(KEY, HOST, "history", i, `local-${i}`),
    );
    pushLocal(upload);
    const download = [0, 1, 2].map((i) =>
      makeWireRecord(KEY, HOST2, "kv", i, `remote-${i}`),
    );
    for (const record of download) server.add(record);

    const result = await mkSession().keyed(KEY).sync();

    expect(result.uploaded).toBe(2);
    expect(result.downloaded).toEqual(download.map((r) => r.id));
    expect(store.status().hosts[HOST]!["history"]).toBe(1);
    expect(store.status().hosts[HOST2]!["kv"]).toBe(2);
    expect(
      decryptStored(store.next({ hostId: HOST2, tag: "kv" }, 2, 1)[0]!),
    ).toBe("remote-2");
  });

  it("fills interior holes via firstFetchable", async () => {
    server = new FakeSyncServer();
    // Local has {0,1,3}: a hole at idx 2 below the latest record.
    const local = [0, 1, 3].map((i) =>
      makeWireRecord(KEY, HOST, "history", i, `local-${i}`),
    );
    pushLocal(local);
    // Remote has a dense 0..=5.
    for (let i = 0; i <= 5; i++) {
      server.add(makeWireRecord(KEY, HOST, "history", i, `remote-${i}`));
    }

    const result = await mkSession().keyed(KEY).sync();

    expect(result.uploaded).toBe(0);
    // The fetched page is [2,3,4,5] — idx 3 was already stored but still
    // reported, matching upstream's per-page id collection.
    expect(result.downloaded).toHaveLength(4);
    expect(store.countIn({ hostId: HOST, tag: "history" }, 0, 6)).toBe(6);
  });

  it("steps over holes the server cannot fill", async () => {
    server = new FakeSyncServer();
    // Local {0,1,3}; remote has {0,1,3,4,5} — idx 2 is missing on BOTH sides.
    pushLocal(
      [0, 1, 3].map((i) =>
        makeWireRecord(KEY, HOST, "history", i, `local-${i}`),
      ),
    );
    for (const i of [0, 1, 3, 4, 5]) {
      server.add(makeWireRecord(KEY, HOST, "history", i, `remote-${i}`));
    }

    const result = await mkSession().keyed(KEY).sync();

    // Only idx 4 and 5 are fetchable past the unfillable hole.
    expect(result.downloaded).toHaveLength(2);
    // The unfillable hole at idx 2 remains; everything else is dense.
    expect(store.countIn({ hostId: HOST, tag: "history" }, 0, 6)).toBe(5);
    expect(store.status().hosts[HOST]!["history"]).toBe(5);
  });

  it("fetches download pages at the negotiated page size", async () => {
    server = new FakeSyncServer({
      [CAP_PAGE_SIZE]: { version: 1, page_size: 2 },
    });
    for (let i = 0; i < 5; i++) {
      server.add(makeWireRecord(KEY, HOST, "history", i, `r${i}`));
    }

    await mkSession().keyed(KEY).sync();

    const calls = server.pageCalls.filter((c) => c.tag === "history");
    // rangeChunks(0, 5, 2) -> widths 2, 2, 1.
    expect(calls.map((c) => c.count)).toEqual([2, 2, 1]);
    expect(calls.map((c) => c.start)).toEqual([0, 2, 4]);
  });

  it("recovers serially when a page comes back short", async () => {
    server = new FakeSyncServer({
      [CAP_PAGE_SIZE]: { version: 1, page_size: 3 },
    });
    for (let i = 0; i < 5; i++) {
      server.add(makeWireRecord(KEY, HOST, "history", i, `r${i}`));
    }
    // The planned chunks are [0,3) + [3,5); make the first page short so the
    // serial recovery path re-fetches from real progress (idx 2 onward).
    server.shortPages.add(0);

    const result = await mkSession().keyed(KEY).sync();

    expect(result.downloaded).toHaveLength(5);
    expect(store.countIn({ hostId: HOST, tag: "history" }, 0, 5)).toBe(5);
    // fetchPage(0,3) returned 2 records; recovery then asked for (2,3).
    expect(server.pageCalls.map((c) => [c.start, c.count])).toEqual([
      [0, 3],
      [2, 3],
    ]);
  });

  it("wraps page-fetch failures as remote-request", async () => {
    server = new FakeSyncServer();
    server.add(makeWireRecord(KEY, HOST, "history", 0, "r0"));
    server.failPages = true;

    await expect(mkSession().keyed(KEY).sync()).rejects.toMatchObject({
      kind: "remote-request",
    });
    expect(store.status().hosts).toEqual({});
  });
});

describe("sync() — key check", () => {
  it("fails closed with wrong-key when the key does not match the remote", async () => {
    server = new FakeSyncServer();
    server.add(makeWireRecord(KEY, HOST, "history", 0, "secret"));

    const keyed = mkSession().keyed(WRONG_KEY);
    await expect(keyed.sync()).rejects.toMatchObject({ kind: "wrong-key" });
    // The eager check (upstream MutEagerFutureCell) reports the same verdict.
    await expect(keyed.keyValid()).resolves.toMatchObject({
      kind: "wrong-key",
    });
    expect(store.status().hosts).toEqual({});
  });

  it("keyValidAgainst refreshes the cached verdict", async () => {
    server = new FakeSyncServer();
    server.add(makeWireRecord(KEY, HOST, "history", 0, "secret"));

    const keyed = mkSession().keyed(KEY);
    await expect(keyed.keyValid()).resolves.toBeUndefined();
    const remoteIndex = await server.recordStatus();
    await expect(keyed.keyValidAgainst(remoteIndex)).resolves.toBeUndefined();
    await expect(keyed.keyValid()).resolves.toBeUndefined();
  });

  it("accepts a matching key and syncs", async () => {
    server = new FakeSyncServer();
    server.add(makeWireRecord(KEY, HOST, "history", 0, "ok"));

    const keyed = mkSession().keyed(KEY);
    await expect(keyed.keyValid()).resolves.toBeUndefined();
    const result = await keyed.sync();
    expect(result.downloaded).toHaveLength(1);
  });
});

describe("sync() — packfile series", () => {
  const manifest = JSON.stringify({ start: 0, end: 2 });

  it("skips packfile ops when the server does not advertise the cap", async () => {
    server = new FakeSyncServer();
    const packfile = makeWireRecord(KEY, HOST, "packfile", 0, manifest);
    server.add(packfile);
    const h0 = makeWireRecord(KEY, HOST, "history", 0, "h0");
    const h1 = makeWireRecord(KEY, HOST, "history", 1, "h1");
    server.add(h0);
    server.add(h1);

    const logs: string[] = [];
    const result = await mkSession({
      log: (_level, message) => logs.push(message),
    })
      .keyed(KEY)
      .sync();

    // Loose history still syncs; the manifest is never fetched.
    expect(result.downloaded).toEqual([h0.id, h1.id]);
    expect(store.status().hosts[HOST]).toEqual({ history: 1 });
    expect(logs.some((m) => m.includes("skipping packfile download op"))).toBe(
      true,
    );
  });

  it("expands manifests through the hook when the cap is advertised", async () => {
    server = new FakeSyncServer({
      [CAP_PACKFILE]: { version: 1, record_count: 10 },
    });
    const packfile = makeWireRecord(KEY, HOST, "packfile", 0, manifest);
    server.add(packfile);

    const expandedIds = [recordId(), recordId()];
    const calls: SyncRecord[][] = [];
    const hooks: SyncPackfileHooks = {
      download: (page) => {
        calls.push(page);
        return Promise.resolve(expandedIds);
      },
    };

    const result = await mkSession({ packfiles: hooks }).keyed(KEY).sync();

    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(1);
    expect(calls[0]![0]!.tag).toBe("packfile");
    // Expanded ids first, then the manifest's own id — upstream order.
    expect(result.downloaded).toEqual([...expandedIds, packfile.id]);
    // The manifest itself is stored opaquely.
    expect(store.status().hosts[HOST]!["packfile"]).toBe(0);
    const stored = store.next({ hostId: HOST, tag: "packfile" }, 0, 1);
    expect(stored[0]!.data).toEqual({ raw: manifest, cek: "" });
  });

  it("skips packfile ops when the cap is advertised but no hook exists", async () => {
    server = new FakeSyncServer({
      [CAP_PACKFILE]: { version: 1, record_count: 10 },
    });
    server.add(makeWireRecord(KEY, HOST, "packfile", 0, manifest));

    const result = await mkSession().keyed(KEY).sync();

    expect(result.downloaded).toEqual([]);
    expect(store.status().hosts).toEqual({});
  });
});

describe("sync() — modes", () => {
  function seedBothDirections(): void {
    server = new FakeSyncServer();
    pushLocal(
      [0, 1].map((i) => makeWireRecord(KEY, HOST, "history", i, `local-${i}`)),
    );
    for (let i = 0; i < 3; i++) {
      server.add(makeWireRecord(KEY, HOST2, "kv", i, `remote-${i}`));
    }
  }

  it("upload mode applies only upload operations", async () => {
    seedBothDirections();

    const result = await mkSession({ mode: "upload" }).keyed(KEY).sync();

    expect(result.uploaded).toBe(2);
    expect(result.downloaded).toEqual([]);
    expect(store.status().hosts[HOST2]).toBeUndefined();
    // The remote side received the upload.
    expect((await server.recordStatus()).hosts[HOST]!["history"]).toBe(1);
  });

  it("download mode applies only download operations", async () => {
    seedBothDirections();

    const result = await mkSession({ mode: "download" }).keyed(KEY).sync();

    expect(result.uploaded).toBe(0);
    expect(result.downloaded).toHaveLength(3);
    expect(store.status().hosts[HOST2]!["kv"]).toBe(2);
    expect(server.postedBatches).toEqual([]);
  });

  it("off mode fails with disabled before touching the network", async () => {
    seedBothDirections();

    await expect(
      mkSession({ mode: "off" }).keyed(KEY).sync(),
    ).rejects.toMatchObject({
      kind: "disabled",
    });
  });
});

describe("sync() — opaque tags", () => {
  it("syncs unknown tags as ordinary encrypted series", async () => {
    server = new FakeSyncServer();
    const records = [0, 1].map((i) =>
      makeWireRecord(KEY, HOST, "future-tag-v9", i, `opaque-${i}`),
    );
    for (const record of records) server.add(record);

    const result = await mkSession().keyed(KEY).sync();

    expect(result.downloaded).toEqual(records.map((r) => r.id));
    expect(store.status().hosts[HOST]!["future-tag-v9"]).toBe(1);
    const stored = store.next({ hostId: HOST, tag: "future-tag-v9" }, 0, 10);
    expect(decryptStored(stored[0]!)).toBe("opaque-0");
  });
});

describe("sync() — no-op", () => {
  it("does nothing when local and remote agree", async () => {
    server = new FakeSyncServer();
    const records = [0, 1].map((i) =>
      makeWireRecord(KEY, HOST, "history", i, `same-${i}`),
    );
    pushLocal(records);
    for (const record of records) server.add(record);

    const result = await mkSession().keyed(KEY).sync();

    expect(result).toEqual({ uploaded: 0, downloaded: [] });
    expect(server.postedBatches).toEqual([]);
    expect(server.pageCalls).toEqual([]);
  });
});
