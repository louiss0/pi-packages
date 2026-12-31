import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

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
import {
  blobPayload,
  buildPackBlob,
  manifestBody,
  type BlobRecordFields,
} from "../../test/packfile-fixtures";
import { unpackPackfileRecords } from "../packfile/blob";
import type { SyncApiClient, SyncRecordsEndpoint } from "./client";
import type { JsonValue } from "./json";
import { createPackfileDownloadHooks } from "./packfile";
import { createPackfileUploadHooks } from "./packfile-upload";
import { createSyncSession, type SyncSession } from "./session";
import { CAP_PACKFILE, type SyncRecord } from "./wire";

const utf8 = new TextEncoder();
const utf8Decode = new TextDecoder();

const KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(0x42));
const HOST = "00000000-0000-7000-8000-0000000000aa";

let recordCounter = 0;
function recordId(): string {
  recordCounter += 1;
  return `00000000-0000-7000-8000-${String(recordCounter).padStart(12, "0")}`;
}

// ---------------------------------------------------------------------------
// Fake sync server with packfile blob support
// ---------------------------------------------------------------------------

class FakePackfileServer implements SyncApiClient {
  private readonly series = new Map<string, Map<string, SyncRecord>>();
  readonly blobs = new Map<string, Uint8Array>();
  readonly blobRequests: string[] = [];
  /** When set, `downloadPackfile` rejects with this error. */
  blobError: Error | undefined;
  /** Recorded `uploadPackfile` calls, in order. */
  readonly uploads: {
    manifestId: string;
    recordIds: string[];
    blob: Uint8Array;
  }[] = [];
  /** When set, `uploadPackfile` rejects with this error. */
  uploadError: Error | undefined;
  /** Ordered `post:<id>` / `upload:<id>` events for ordering assertions. */
  readonly events: string[] = [];

  constructor(private readonly capabilities: Record<string, JsonValue> = {}) {}

  private static seriesKey(hostId: string, tag: string): string {
    return JSON.stringify([hostId, tag]);
  }

  add(record: SyncRecord): void {
    const key = FakePackfileServer.seriesKey(record.hostId, record.tag);
    let bucket = this.series.get(key);
    if (bucket === undefined) {
      bucket = new Map();
      this.series.set(key, bucket);
    }
    bucket.set(record.id, record);
  }

  addBlob(manifestId: string, blob: Uint8Array): void {
    this.blobs.set(manifestId, blob);
  }

  private sorted(hostId: string, tag: string): SyncRecord[] {
    const bucket = this.series.get(FakePackfileServer.seriesKey(hostId, tag));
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
      fetchPage: (start, count) =>
        Promise.resolve(
          this.sorted(series.hostId, series.tag)
            .filter((r) => r.idx >= start)
            .slice(0, count),
        ),
    };
  }

  postRecords(records: SyncRecord[]): Promise<void> {
    for (const record of records) {
      this.events.push(`post:${record.id}`);
      this.add(record);
    }
    return Promise.resolve();
  }

  getServerCapability(name: string): Promise<JsonValue | undefined> {
    return Promise.resolve(this.capabilities[name]);
  }

  downloadPackfile(manifestId: string): Promise<Uint8Array> {
    this.blobRequests.push(manifestId);
    if (this.blobError !== undefined) return Promise.reject(this.blobError);
    const blob = this.blobs.get(manifestId);
    if (blob === undefined) {
      return Promise.reject(new Error(`no blob for manifest ${manifestId}`));
    }
    return Promise.resolve(blob);
  }

  uploadPackfile(
    manifestId: string,
    recordIds: readonly string[],
    blob: Uint8Array,
  ): Promise<void> {
    if (this.uploadError !== undefined) return Promise.reject(this.uploadError);
    this.uploads.push({ manifestId, recordIds: [...recordIds], blob });
    this.events.push(`upload:${manifestId}`);
    return Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// Record builders
// ---------------------------------------------------------------------------

function makeWireRecord(
  tag: string,
  idx: number,
  data: { raw: string; cek: string },
  overrides: Partial<SyncRecord> = {},
): SyncRecord {
  return {
    id: recordId(),
    idx,
    hostId: HOST,
    timestampNs: 1_700_000_000_000_000_000n + BigInt(idx),
    version: "v2",
    tag,
    data,
    ...overrides,
  };
}

/** An encrypted wire record (history/kv/etc). */
function encryptedRecord(
  tag: string,
  idx: number,
  payload: Uint8Array,
  overrides: Partial<SyncRecord> = {},
): SyncRecord {
  const id = recordId();
  const version = "v2";
  const data = encryptSync(
    payload,
    KEY,
    recordImplicitAssertion({ id, idx, version, tag, host: HOST }),
  );
  return {
    id,
    idx,
    hostId: HOST,
    timestampNs: 1_700_000_000_000_000_000n + BigInt(idx),
    version,
    tag,
    data,
    ...overrides,
  };
}

/** A plaintext packfile manifest wire record. */
function manifestRecord(
  idx: number,
  body: string,
  overrides: Partial<SyncRecord> = {},
): SyncRecord {
  return makeWireRecord(
    "packfile",
    idx,
    { raw: body, cek: "" },
    { version: "v1", ...overrides },
  );
}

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

/** Push wire records into the local store (as if previously synced). */
function pushLocal(store: RecordsStore, records: SyncRecord[]): void {
  store.pushBatchRows(records.map(storeRowFromRecord));
}

function decryptPayload(record: {
  id: string;
  idx: number;
  hostId: string;
  version: string;
  tag: string;
  data: { raw: string; cek: string };
}): string {
  const payload = decryptSync(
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
  return utf8Decode.decode(payload);
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

let dir: string;
let store: RecordsStore;
let server: FakePackfileServer;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-packfile-"));
  store = openRecordsStore(
    join(dir, "records.db"),
    createNodeRecordsStoreDeps(),
  );
  server = new FakePackfileServer({
    [CAP_PACKFILE]: { version: 1, record_count: 100 },
  });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function mkSession(): SyncSession {
  return createSyncSession({
    client: server,
    store,
    packfiles: createPackfileDownloadHooks({ client: server, store }),
  });
}

/** A manifest covering history idx `start..=end`, plus its matching blob. */
function packedHistory(
  start: number,
  end: number,
  manifestIdx = 0,
): { manifest: SyncRecord; blobRecords: BlobRecordFields[] } {
  const blobRecords: BlobRecordFields[] = [];
  for (let idx = start; idx <= end; idx++) {
    blobRecords.push({
      id: recordId(),
      idx,
      hostId: HOST,
      timestampNs: 1_700_000_000_000_000_000n + BigInt(idx),
      version: "v2",
      tag: "history",
      payload: blobPayload(`packed-${idx}`),
    });
  }
  const manifest = manifestRecord(
    manifestIdx,
    manifestBody({
      hostId: HOST,
      tag: "history",
      startIdx: start,
      endIdx: end,
    }),
  );
  return { manifest, blobRecords };
}

function servePacked(packed: {
  manifest: SyncRecord;
  blobRecords: BlobRecordFields[];
}): void {
  server.add(packed.manifest);
  server.addBlob(
    packed.manifest.id,
    buildPackBlob(packed.blobRecords, KEY, {
      id: packed.manifest.id,
      idx: packed.manifest.idx,
      version: packed.manifest.version,
      hostId: packed.manifest.hostId,
      tag: packed.manifest.tag,
    }),
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("packfile download — session integration", () => {
  it("expands packed history so it is available after sync", async () => {
    const packed = packedHistory(0, 2);
    servePacked(packed);
    // Mixed fixture: two loose history records beyond the packed range.
    const loose = [3, 4].map((i) =>
      encryptedRecord("history", i, blobPayload(`loose-${i}`)),
    );
    for (const record of loose) server.add(record);

    const result = await mkSession().keyed(KEY).sync();

    // The blob was fetched exactly once, for the manifest id.
    expect(server.blobRequests).toEqual([packed.manifest.id]);

    // Expanded ids first, then the manifest id, then the loose page ids.
    const expandedIds = packed.blobRecords.map((r) => r.id);
    expect(result.downloaded.slice(0, expandedIds.length + 1)).toEqual([
      ...expandedIds,
      packed.manifest.id,
    ]);
    expect(result.downloaded).toContain(loose[0]!.id);
    expect(result.downloaded).toContain(loose[1]!.id);

    // Packed history is present and decryptable in the local store.
    expect(store.countIn({ hostId: HOST, tag: "history" }, 0, 5)).toBe(5);
    const page = store.next({ hostId: HOST, tag: "history" }, 0, 10);
    expect(page.map((r) => r.idx)).toEqual([0, 1, 2, 3, 4]);
    expect(decryptPayload(page[0]!)).toBe("packed-0");
    expect(decryptPayload(page[2]!)).toBe("packed-2");
    expect(decryptPayload(page[3]!)).toBe("loose-3");
    // The manifest itself is stored opaquely.
    expect(store.status().hosts[HOST]!["packfile"]).toBe(0);
  });

  it("skips the blob download when the covered range is already present", async () => {
    const packed = packedHistory(0, 2);
    servePacked(packed);
    // Local already holds equivalent coverage (different ids — upstream
    // only compares the count in range, not identity).
    pushLocal(
      store,
      [0, 1, 2].map((i) =>
        encryptedRecord("history", i, blobPayload(`local-${i}`)),
      ),
    );
    // Remote also has one extra loose record to download.
    server.add(encryptedRecord("history", 3, blobPayload("loose-3")));

    const result = await mkSession().keyed(KEY).sync();

    expect(server.blobRequests).toEqual([]);
    // Covered ids still reported (existing local records), like upstream.
    const localIds = store
      .next({ hostId: HOST, tag: "history" }, 0, 3)
      .map((r) => r.id);
    expect(result.downloaded.slice(0, 3)).toEqual(localIds);
    expect(result.downloaded).toContain(
      store.next({ hostId: HOST, tag: "history" }, 3, 1)[0]!.id,
    );
    // The manifest record itself still syncs.
    expect(store.status().hosts[HOST]!["packfile"]).toBe(0);
  });

  it("downloads when coverage is only partial", async () => {
    const packed = packedHistory(0, 2);
    servePacked(packed);
    // Only idx 0 present locally — the range is not fully covered.
    pushLocal(store, [encryptedRecord("history", 0, blobPayload("local-0"))]);

    await mkSession().keyed(KEY).sync();

    expect(server.blobRequests).toEqual([packed.manifest.id]);
    // All three packed records landed (idx 0 insert-or-ignored).
    expect(store.countIn({ hostId: HOST, tag: "history" }, 0, 3)).toBe(3);
  });

  it("logs and skips a permanently malformed manifest", async () => {
    const bad = manifestRecord(0, "001{not json");
    server.add(bad);
    const good = packedHistory(0, 1, 1);
    servePacked(good);

    const logs: string[] = [];
    const session = createSyncSession({
      client: server,
      store,
      packfiles: createPackfileDownloadHooks({
        client: server,
        store,
        log: (_level, message) => logs.push(message),
      }),
      log: (_level, message) => logs.push(message),
    });

    const result = await session.keyed(KEY).sync();

    // Sync succeeded; the bad manifest was skipped, the good one expanded.
    expect(result.downloaded).toContain(good.manifest.id);
    expect(result.downloaded).toContain(bad.id);
    expect(store.countIn({ hostId: HOST, tag: "history" }, 0, 2)).toBe(2);
    expect(logs.some((m) => m.includes("sync-packfile-unexpandable"))).toBe(
      true,
    );
    // Only the good manifest's blob was fetched.
    expect(server.blobRequests).toEqual([good.manifest.id]);
  });

  it("skips a manifest whose blob can never be unpacked", async () => {
    const packed = packedHistory(0, 1);
    server.add(packed.manifest);
    // A blob encrypted under a different PackIA (wrong manifest idx).
    server.addBlob(
      packed.manifest.id,
      buildPackBlob(packed.blobRecords, KEY, {
        id: packed.manifest.id,
        idx: packed.manifest.idx + 1, // assertion mismatch
        version: packed.manifest.version,
        hostId: packed.manifest.hostId,
        tag: packed.manifest.tag,
      }),
    );

    const logs: string[] = [];
    const session = createSyncSession({
      client: server,
      store,
      packfiles: createPackfileDownloadHooks({
        client: server,
        store,
        log: (_level, message) => logs.push(message),
      }),
    });

    const result = await session.keyed(KEY).sync();

    // Permanent unpack failure: skipped, sync still succeeds, manifest stored.
    expect(result.downloaded).toEqual([packed.manifest.id]);
    expect(store.status().hosts[HOST]!["packfile"]).toBe(0);
    expect(store.status().hosts[HOST]!["history"]).toBeUndefined();
    expect(logs.some((m) => m.includes("sync-packfile-unexpandable"))).toBe(
      true,
    );
  });

  it("aborts the sync when the blob download fails transiently", async () => {
    const packed = packedHistory(0, 1);
    servePacked(packed);
    server.blobError = new Error("connection reset");

    await expect(mkSession().keyed(KEY).sync()).rejects.toMatchObject({
      kind: "remote-request",
    });
    // Nothing from the failed expansion was stored.
    expect(store.status().hosts[HOST]?.["history"]).toBeUndefined();
  });

  it("processes every manifest in a multi-manifest page", async () => {
    const first = packedHistory(0, 1, 0);
    const second = packedHistory(2, 3, 1);
    servePacked(first);
    servePacked(second);

    const result = await mkSession().keyed(KEY).sync();

    expect(server.blobRequests.sort()).toEqual(
      [first.manifest.id, second.manifest.id].sort(),
    );
    expect(store.countIn({ hostId: HOST, tag: "history" }, 0, 4)).toBe(4);
    const page = store.next({ hostId: HOST, tag: "history" }, 0, 10);
    expect(page.map((r) => decryptPayload(r))).toEqual([
      "packed-0",
      "packed-1",
      "packed-2",
      "packed-3",
    ]);
    expect(result.downloaded).toHaveLength(6); // 4 records + 2 manifests
  });
});

describe("packfile download — hook error classification", () => {
  it("treats manifest parse failures as permanent", async () => {
    const hooks = createPackfileDownloadHooks({ client: server, store });
    const bad = manifestRecord(0, "not-a-manifest");
    const logs: string[] = [];
    const hooked = createPackfileDownloadHooks({
      client: server,
      store,
      log: (_l, m) => logs.push(m),
    });
    expect(hooks.download).toBeDefined();
    expect(hooked.download).toBeDefined();
    await expect(hooked.download!([bad], KEY)).resolves.toEqual([]);
    expect(logs.some((m) => m.includes("sync-packfile-unexpandable"))).toBe(
      true,
    );
    expect(logs.some((m) => m.includes(bad.id))).toBe(true);
  });

  it("propagates store failures as transient errors", async () => {
    const packed = packedHistory(0, 1);
    servePacked(packed);
    store.close();
    try {
      const closed = createPackfileDownloadHooks({ client: server, store });
      await expect(closed.download!([packed.manifest], KEY)).rejects.toThrow();
    } finally {
      // Reopen so afterEach closes a live handle.
      store = openRecordsStore(
        join(dir, "records.db"),
        createNodeRecordsStoreDeps(),
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Upload (#66)
// ---------------------------------------------------------------------------

/** Decrypt a `StoredRecord`'s payload back to text for assertions. */
function storedPayload(record: {
  id: string;
  idx: number;
  hostId: string;
  version: string;
  tag: string;
  data: { raw: string; cek: string };
}): string {
  return utf8Decode.decode(
    decryptSync(
      record.data,
      KEY,
      recordImplicitAssertion({
        id: record.id,
        idx: record.idx,
        version: record.version,
        tag: record.tag,
        host: record.hostId,
      }),
    ),
  );
}

function mkUploadSession(
  target: FakePackfileServer = server,
  hooks?: Parameters<typeof createSyncSession>[0]["packfiles"],
): SyncSession {
  return createSyncSession({
    client: target,
    store,
    packfiles:
      hooks ??
      ({
        ...createPackfileDownloadHooks({ client: target, store }),
        ...createPackfileUploadHooks({ client: target, store }),
      } as const),
  });
}

describe("packfile upload — session integration", () => {
  it("packs covered history, uploads the blob, then posts the manifest", async () => {
    // Local: history idx 0..=2 plus the manifest covering them.
    const covered = [0, 1, 2].map((i) =>
      encryptedRecord("history", i, blobPayload(`local-${i}`)),
    );
    pushLocal(store, covered);
    const manifest = manifestRecord(
      0,
      manifestBody({ hostId: HOST, tag: "history", startIdx: 0, endIdx: 2 }),
    );
    pushLocal(store, [manifest]);

    const result = await mkUploadSession().keyed(KEY).sync();

    // 3 loose history records + 1 manifest record.
    expect(result.uploaded).toBe(4);
    expect(server.uploads).toHaveLength(1);
    const upload = server.uploads[0]!;
    expect(upload.manifestId).toBe(manifest.id);
    expect(upload.recordIds).toEqual(covered.map((r) => r.id));

    // The blob round-trips through the same decoder the download path uses.
    const unpacked = unpackPackfileRecords(upload.blob, KEY, manifest);
    expect(unpacked.map((r) => r.id)).toEqual(upload.recordIds);
    expect(unpacked.map((r) => r.idx)).toEqual([0, 1, 2]);
    expect(unpacked.map(storedPayload)).toEqual([
      "local-0",
      "local-1",
      "local-2",
    ]);

    // Upstream order: blobs upload before the manifest records post.
    expect(server.events.indexOf(`upload:${manifest.id}`)).toBeLessThan(
      server.events.indexOf(`post:${manifest.id}`),
    );
    // The covered history still posts as loose records.
    for (const record of covered) {
      expect(server.events).toContain(`post:${record.id}`);
    }
  });

  it("packs every manifest in a multi-manifest page", async () => {
    const firstCovered = [0, 1].map((i) =>
      encryptedRecord("history", i, blobPayload(`a-${i}`)),
    );
    const secondCovered = [2, 3].map((i) =>
      encryptedRecord("history", i, blobPayload(`b-${i}`)),
    );
    pushLocal(store, [...firstCovered, ...secondCovered]);
    const first = manifestRecord(
      0,
      manifestBody({ hostId: HOST, tag: "history", startIdx: 0, endIdx: 1 }),
    );
    const second = manifestRecord(
      1,
      manifestBody({ hostId: HOST, tag: "history", startIdx: 2, endIdx: 3 }),
    );
    pushLocal(store, [first, second]);

    const result = await mkUploadSession().keyed(KEY).sync();

    expect(result.uploaded).toBe(6); // 4 history + 2 manifests
    expect(server.uploads.map((u) => u.manifestId).sort()).toEqual(
      [first.id, second.id].sort(),
    );
    for (const upload of server.uploads) {
      const manifest = upload.manifestId === first.id ? first : second;
      const expected = manifest === first ? firstCovered : secondCovered;
      expect(upload.recordIds).toEqual(expected.map((r) => r.id));
      const unpacked = unpackPackfileRecords(upload.blob, KEY, manifest);
      expect(unpacked.map((r) => r.idx)).toEqual(expected.map((r) => r.idx));
    }
  });

  it("fails closed on a malformed local manifest", async () => {
    const covered = [0, 1].map((i) =>
      encryptedRecord("history", i, blobPayload(`local-${i}`)),
    );
    pushLocal(store, covered);
    const bad = manifestRecord(0, "001{not json");
    pushLocal(store, [bad]);

    await expect(mkUploadSession().keyed(KEY).sync()).rejects.toMatchObject({
      kind: "remote-request",
    });

    // The malformed manifest was never posted or uploaded; the covered
    // history still went up as loose records before the packfile op.
    expect(server.uploads).toHaveLength(0);
    expect(server.events).not.toContain(`post:${bad.id}`);
    for (const record of covered) {
      expect(server.events).toContain(`post:${record.id}`);
    }
  });

  it("fails closed when the blob upload fails", async () => {
    const history = encryptedRecord("history", 0, blobPayload("local-0"));
    const manifest = manifestRecord(
      0,
      manifestBody({ hostId: HOST, tag: "history", startIdx: 0, endIdx: 0 }),
    );
    pushLocal(store, [history, manifest]);
    server.uploadError = new Error("presigned PUT rejected");

    await expect(mkUploadSession().keyed(KEY).sync()).rejects.toMatchObject({
      kind: "remote-request",
    });
    // Loose history went up; the manifest was neither uploaded nor posted.
    expect(server.events).toContain(`post:${history.id}`);
    expect(server.events).not.toContain(`post:${manifest.id}`);
    expect(server.uploads).toHaveLength(0);
  });

  it("skips the packfile op entirely without the capability", async () => {
    const bare = new FakePackfileServer(); // no capabilities at all
    const history = encryptedRecord("history", 0, blobPayload("local-0"));
    const manifest = manifestRecord(
      0,
      manifestBody({ hostId: HOST, tag: "history", startIdx: 0, endIdx: 0 }),
    );
    pushLocal(store, [history, manifest]);

    const result = await mkUploadSession(bare).keyed(KEY).sync();

    // Loose history covers the range, so only it uploads; the manifest
    // stays local-only like an old upstream client.
    expect(result.uploaded).toBe(1);
    expect(bare.uploads).toHaveLength(0);
    expect(bare.events).toContain(`post:${history.id}`);
    expect(bare.events).not.toContain(`post:${manifest.id}`);
  });

  it("skips the packfile op when the upload hook is absent", async () => {
    const history = encryptedRecord("history", 0, blobPayload("local-0"));
    const manifest = manifestRecord(
      0,
      manifestBody({ hostId: HOST, tag: "history", startIdx: 0, endIdx: 0 }),
    );
    pushLocal(store, [history, manifest]);

    const result = await mkUploadSession(server, {
      ...createPackfileDownloadHooks({ client: server, store }),
    })
      .keyed(KEY)
      .sync();

    expect(result.uploaded).toBe(1);
    expect(server.uploads).toHaveLength(0);
    expect(server.events).toContain(`post:${history.id}`);
    expect(server.events).not.toContain(`post:${manifest.id}`);
  });
});
