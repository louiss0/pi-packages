import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AtuinKey } from "../crypto/key";
import {
  decryptSync,
  encryptSync,
  packEncryptedData,
  recordImplicitAssertion,
} from "../crypto/envelope";
import {
  serializeHistoryCreateRecord,
  serializeHistoryDeleteRecord,
  type HistoryRecordFields,
} from "../history/record";
import {
  buildPackBlob,
  manifestBody,
  type BlobRecordFields,
} from "../../test/packfile-fixtures";
import { unpackPackfileRecords } from "../packfile/blob";
import {
  unreachableDaemonProbe,
  verifiedDaemonProbe,
} from "../../test/fake-daemon";
import {
  createNodeHistoryWriterDeps,
  openHistoryWriteStore,
} from "../history/writer";
import {
  createNodeRecordsStoreDeps,
  openRecordsStore,
  type StoreRecordInsert,
} from "../records/store";
import {
  createNodeMetaDeps,
  openMetaStore,
  saveSessionToken,
} from "../state/meta";
import type { SyncFetch, SyncFetchResponse } from "./client";
import { SYNC_LEASE_FILENAME } from "./lease";
import {
  createNodeSyncServiceDeps,
  createSyncService,
  type SyncServiceDeps,
} from "./service";

const KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(0x42));
const LOCAL_HOST = "00000000-0000-7000-8000-0000000000aa";
const REMOTE_HOST = "00000000-0000-7000-8000-0000000000bb";
const HISTORY_ID = "0123456789abcdef0123456789abcdef";

let dir: string;
let dataDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-sync-svc-"));
  dataDir = join(dir, "atuin");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "key"), KEY.encode());
  const meta = openMetaStore(join(dataDir, "meta.db"), createNodeMetaDeps());
  try {
    saveSessionToken(meta, "sess-token");
  } finally {
    meta.close();
  }
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fake sync server over SyncFetch
// ---------------------------------------------------------------------------

interface FakeServer {
  fetch: SyncFetch;
  posted: unknown[];
  nextCalls: number;
  statusCalls: number;
  /** Manifest ids whose blob was fetched through the presigned URL. */
  blobFetches: string[];
  /** Ordered `descriptor:`/`put:`/`confirm:`/`post:` events. */
  events: string[];
  /** Packfile upload descriptors received via `POST /api/v0/packfiles`. */
  packfileUploads: {
    manifestId: string;
    records: string[];
    packfileSizeBytes: number;
  }[];
  /** Blob bytes PUT to presigned `/files/upload/{id}` URLs, by manifest id. */
  uploadedBlobs: Map<string, Uint8Array>;
  /** Manifest ids confirmed via `POST /api/v0/packfiles/{id}/confirm`. */
  packfileConfirms: string[];
}

function jsonResponse(
  body: unknown,
  headers: Record<string, string> = {},
): SyncFetchResponse {
  const text = JSON.stringify(body);
  return {
    status: 200,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: () => Promise.resolve(text),
    bytes: () => Promise.resolve(new TextEncoder().encode(text)),
  };
}

function bytesResponse(bytes: Uint8Array): SyncFetchResponse {
  return {
    status: 200,
    headers: { get: () => null },
    text: () => Promise.resolve(""),
    bytes: () => Promise.resolve(bytes),
  };
}

/**
 * Remote state: `remoteIdx` maps (host,tag) -> highest served idx and
 * `remoteRecords` the wire JSON served by `/record/next`.
 * `packfiles` maps a manifest record id to its blob bytes; the
 * `/api/v0/packfiles/{id}` route answers a presigned URL under `/files/`.
 */
function fakeServer(remote: {
  status?: Record<string, Record<string, number>>;
  records?: Record<string, unknown>[];
  capabilities?: Record<string, unknown>;
  packfiles?: Record<string, Uint8Array>;
}): FakeServer {
  const state: FakeServer = {
    posted: [],
    nextCalls: 0,
    statusCalls: 0,
    blobFetches: [],
    events: [],
    packfileUploads: [],
    uploadedBlobs: new Map(),
    packfileConfirms: [],
    fetch: async (url, init) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/api/v0/capabilities")) {
        return jsonResponse({
          version: "1",
          capabilities: remote.capabilities ?? {},
        });
      }
      // Packfile upload: descriptor -> presigned PUT -> confirm.
      if (u.pathname === "/api/v0/packfiles" && init.method === "POST") {
        const body = JSON.parse(
          typeof init.body === "string" ? init.body : "{}",
        ) as {
          manifest_id?: string;
          records?: string[];
          packfile_size_bytes?: number;
        };
        const manifestId = body.manifest_id ?? "";
        state.packfileUploads.push({
          manifestId,
          records: body.records ?? [],
          packfileSizeBytes: body.packfile_size_bytes ?? 0,
        });
        state.events.push(`descriptor:${manifestId}`);
        return jsonResponse({
          upload_url: `http://127.0.0.1:9/files/upload/${manifestId}`,
        });
      }
      const confirmMatch = /\/api\/v0\/packfiles\/([0-9a-f-]+)\/confirm$/.exec(
        u.pathname,
      );
      if (confirmMatch !== null && init.method === "POST") {
        state.packfileConfirms.push(confirmMatch[1]!);
        state.events.push(`confirm:${confirmMatch[1]}`);
        return jsonResponse({});
      }
      const uploadMatch = /^\/files\/upload\/([0-9a-f-]+)$/.exec(u.pathname);
      if (uploadMatch !== null && init.method === "PUT") {
        const manifestId = uploadMatch[1]!;
        state.uploadedBlobs.set(
          manifestId,
          init.body instanceof Uint8Array ? init.body : new Uint8Array(0),
        );
        state.events.push(`put:${manifestId}`);
        return bytesResponse(new Uint8Array(0));
      }
      const packfileMatch = /\/api\/v0\/packfiles\/([0-9a-f-]+)$/.exec(
        u.pathname,
      );
      if (packfileMatch !== null && init.method === "GET") {
        const manifestId = packfileMatch[1]!;
        if (remote.packfiles?.[manifestId] === undefined) {
          return {
            status: 404,
            headers: { get: () => null },
            text: () => Promise.resolve("no such packfile"),
            bytes: () => Promise.resolve(new Uint8Array(0)),
          };
        }
        return jsonResponse({
          download_url: `http://127.0.0.1:9/files/${manifestId}`,
        });
      }
      const blobMatch = /^\/files\/([0-9a-f-]+)$/.exec(u.pathname);
      if (blobMatch !== null) {
        const manifestId = blobMatch[1]!;
        const blob = remote.packfiles?.[manifestId];
        if (blob === undefined) {
          return {
            status: 404,
            headers: { get: () => null },
            text: () => Promise.resolve("missing blob"),
            bytes: () => Promise.resolve(new Uint8Array(0)),
          };
        }
        state.blobFetches.push(manifestId);
        return bytesResponse(blob);
      }
      if (u.pathname.endsWith("/api/v0/record/next")) {
        state.nextCalls += 1;
        const start = Number(u.searchParams.get("start") ?? "0");
        const count = Number(u.searchParams.get("count") ?? "100");
        const host = u.searchParams.get("host");
        const tag = u.searchParams.get("tag");
        const all = (remote.records ?? []).filter((r) => {
          const rec = r as {
            idx: number;
            host?: { id?: string };
            tag?: string;
          };
          if (Number(rec.idx) < start) return false;
          if (host !== null && rec.host?.id !== host) return false;
          if (tag !== null && rec.tag !== tag) return false;
          return true;
        });
        return jsonResponse(all.slice(0, count));
      }
      if (u.pathname.endsWith("/api/v0/record") && init.method === "GET") {
        state.statusCalls += 1;
        return jsonResponse(
          { hosts: remote.status ?? {} },
          { "atuin-version": "18" },
        );
      }
      if (u.pathname.endsWith("/api/v0/record") && init.method === "POST") {
        const batch = JSON.parse(
          typeof init.body === "string" ? init.body : "[]",
        ) as { id?: string }[];
        state.posted.push(batch);
        for (const record of batch) {
          state.events.push(`post:${record.id ?? ""}`);
        }
        return jsonResponse({});
      }
      return {
        status: 404,
        headers: { get: () => null },
        text: () => Promise.resolve("not found"),
        bytes: () => Promise.resolve(new TextEncoder().encode("not found")),
      };
    },
  };
  return state;
}

// ---------------------------------------------------------------------------
// Service fixture helpers
// ---------------------------------------------------------------------------

function serviceDeps(
  server: FakeServer,
  env: Record<string, string | undefined> = {},
  nowMs = () => 1_800_000_000_000,
): SyncServiceDeps {
  return {
    ...createNodeSyncServiceDeps(),
    env: {
      ATUIN_DATA_DIR: dataDir,
      ATUIN_SYNC_ADDRESS: "http://127.0.0.1:9",
      ATUIN_SYNC_PROTOCOL: "legacy",
      ...env,
    },
    homeDir: dir,
    cwd: dir,
    fetch: server.fetch,
    nowMs,
  };
}

/** Push one encrypted history record into the local records.db. */
function pushLocalRecord(payload: Uint8Array): void {
  const records = openRecordsStore(
    join(dataDir, "records.db"),
    createNodeRecordsStoreDeps(),
  );
  try {
    const id = "11111111-1111-7111-8111-111111111111";
    const encrypted = encryptSync(
      payload,
      KEY,
      recordImplicitAssertion({
        id,
        idx: 0,
        version: "v2",
        tag: "history",
        host: LOCAL_HOST,
      }),
    );
    const packed = packEncryptedData(encrypted);
    const row: StoreRecordInsert = {
      id,
      idx: 0,
      host: LOCAL_HOST,
      tag: "history",
      timestampNs: 1_700_000_000_000_000_000n,
      version: "v2",
      data: packed.data,
      cek: packed.cek,
    };
    records.pushUnique(row);
  } finally {
    records.close();
  }
}

/**
 * Push a plaintext `packfile` manifest record into the local records.db —
 * what another Atuin component's `try_pack` would have written.
 */
function pushLocalManifest(id: string, body: string, idx = 0): void {
  const records = openRecordsStore(
    join(dataDir, "records.db"),
    createNodeRecordsStoreDeps(),
  );
  try {
    records.pushUnique({
      id,
      idx,
      host: LOCAL_HOST,
      tag: "packfile",
      timestampNs: 1_700_000_000_000_000_000n,
      version: "v1",
      data: new TextEncoder().encode(body),
      cek: new TextEncoder().encode(""),
    });
  } finally {
    records.close();
  }
}

function plaintextCount(): number {
  const dbPath = join(dataDir, "history.db");
  if (!existsSync(dbPath)) return 0;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM history").get() as {
      n: number;
    };
    return row.n;
  } finally {
    db.close();
  }
}

function seedPlaintextRow(): void {
  const history = openHistoryWriteStore(
    join(dataDir, "history.db"),
    createNodeHistoryWriterDeps(),
  );
  try {
    history.insertOrIgnore({
      id: HISTORY_ID,
      timestampNs: 1_700_000_000_000_000_000n,
      durationNs: 1n,
      exit: 0,
      command: "secret-cmd",
      cwd: "/x",
      session: "s",
      cmdOrigin: "h:u",
      author: "u",
    });
  } finally {
    history.close();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SyncService — gating", () => {
  it("auto tick skips when auto_sync is disabled; manual still syncs", async () => {
    const server = fakeServer({});
    const service = createSyncService(
      serviceDeps(server, { ATUIN_AUTO_SYNC: "false" }),
    );
    const auto = await service.autoSyncTick();
    expect(auto.status).toBe("skipped");
    expect(server.statusCalls).toBe(0);

    const manual = await service.manualSync();
    expect(manual.status, JSON.stringify(manual)).toBe("synced");
    expect(server.statusCalls).toBeGreaterThan(0);
    service.close();
  });

  it("auto tick skips until sync_frequency elapses, then syncs", async () => {
    let now = 1_800_000_000_000;
    const server = fakeServer({});
    const service = createSyncService(
      serviceDeps(server, { ATUIN_SYNC_FREQUENCY: "5m" }, () => now),
    );
    expect((await service.autoSyncTick()).status).toBe("synced");
    const afterFirst = server.statusCalls;
    expect(afterFirst).toBeGreaterThan(0);

    // Immediately after: not due.
    now += 60_000;
    const again = await service.autoSyncTick();
    expect(again.status).toBe("skipped");
    expect(server.statusCalls).toBe(afterFirst);

    // Past the frequency: due again.
    now += 300_000;
    expect((await service.autoSyncTick()).status).toBe("synced");
    expect(server.statusCalls).toBeGreaterThan(afterFirst);
    service.close();
  });

  it("manual sync in off mode uploads local records without downloading", async () => {
    const server = fakeServer({});
    pushLocalRecord(new Uint8Array([1, 2, 3]));
    const service = createSyncService(
      serviceDeps(server, { ATUIN_SYNC__MODE: "off" }),
    );
    const result = await service.manualSync();
    expect(result.status, JSON.stringify(result)).toBe("synced");
    expect(result.uploaded).toBe(1);
    expect(server.posted).toHaveLength(1);
    // Upload-only: the download endpoint was never touched.
    expect(server.nextCalls).toBe(0);
    service.close();
  });

  it("upload mode never downloads; download mode never uploads", async () => {
    const server = fakeServer({
      status: { [REMOTE_HOST]: { history: 0 } },
      records: [remoteDeleteRecord()],
    });
    pushLocalRecord(new Uint8Array([1, 2, 3]));
    seedPlaintextRow();

    const uploadOnly = createSyncService(
      serviceDeps(server, { ATUIN_SYNC__MODE: "upload" }),
    );
    const up = await uploadOnly.manualSync();
    expect(up.status, JSON.stringify(up)).toBe("synced");
    expect(up.uploaded).toBe(1);
    // No download ops applied (record/next calls here are only the
    // upstream key-validity probe, which reads but never applies records).
    expect(up.downloaded).toBe(0);
    expect(plaintextCount()).toBe(1); // tombstone not applied
    uploadOnly.close();

    const downloadOnly = createSyncService(
      serviceDeps(server, { ATUIN_SYNC__MODE: "download" }),
    );
    const down = await downloadOnly.manualSync();
    expect(down.status).toBe("synced");
    expect(down.uploaded).toBe(0);
    expect(down.downloaded).toBe(1);
    // The remote tombstone removed the plaintext row.
    expect(plaintextCount()).toBe(0);
    downloadOnly.close();
  });
});

describe("SyncService — lease and concurrency", () => {
  it("auto sync skips quietly and manual reports in-progress while leased", async () => {
    const server = fakeServer({});
    // A live foreign holder: pid = this process is alive.
    writeFileSync(
      join(dataDir, SYNC_LEASE_FILENAME),
      JSON.stringify({ pid: process.pid, token: "other", acquiredAt: "" }),
    );
    const service = createSyncService(serviceDeps(server));
    expect((await service.autoSyncTick()).status).toBe("skipped");
    expect((await service.manualSync()).status).toBe("in-progress");
    expect(server.statusCalls).toBe(0);
    service.close();
  });

  it("a second manual sync while one runs reports in-progress", async () => {
    const server = fakeServer({});
    const service = createSyncService(serviceDeps(server));
    const first = service.manualSync();
    const second = await service.manualSync();
    expect(second.status).toBe("in-progress");
    expect((await first).status, JSON.stringify(await first)).toBe("synced");
    service.close();
  });
});

describe("SyncService — tombstones end to end", () => {
  it("a remote delete record removes the plaintext row", async () => {
    const server = fakeServer({
      status: { [REMOTE_HOST]: { history: 0 } },
      records: [remoteDeleteRecord()],
    });
    seedPlaintextRow();
    const service = createSyncService(serviceDeps(server));
    const result = await service.manualSync();
    expect(result.status, JSON.stringify(result)).toBe("synced");
    expect(result.downloaded).toBe(1);
    expect(result.materialized).toBe(1);
    expect(plaintextCount()).toBe(0);
    service.close();
  });
});

describe("SyncService — daemon index rebuild", () => {
  const ATUIN_HOME_DIR = () => join(dir, "atuin-home");

  /** `[daemon] enabled = true` in the config.toml ATUIN_HOME resolves. */
  function enableDaemonConfig(): void {
    const home = ATUIN_HOME_DIR();
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.toml"), "[daemon]\nenabled = true\n");
  }

  function daemonDeps(
    server: FakeServer,
    probeDaemon: NonNullable<SyncServiceDeps["probeDaemon"]>,
  ): SyncServiceDeps {
    return {
      ...serviceDeps(server, { ATUIN_HOME: ATUIN_HOME_DIR() }),
      probeDaemon,
    };
  }

  it("requests RebuildIndex on a verified daemon after downloads land", async () => {
    enableDaemonConfig();
    const server = fakeServer({
      status: { [REMOTE_HOST]: { history: 0 } },
      records: [remoteDeleteRecord()],
    });
    seedPlaintextRow();
    const { probe, session } = verifiedDaemonProbe();
    const service = createSyncService(daemonDeps(server, probe));

    const result = await service.manualSync();
    expect(result.status, JSON.stringify(result)).toBe("synced");
    expect(result.downloaded).toBe(1);
    expect(session.rebuildIndex).toHaveBeenCalledTimes(1);
    expect(session.close).toHaveBeenCalledTimes(1);
    service.close();
  });

  it("skips the rebuild when nothing downloaded", async () => {
    enableDaemonConfig();
    const server = fakeServer({});
    const { probe, session } = verifiedDaemonProbe();
    const service = createSyncService(daemonDeps(server, probe));

    const result = await service.manualSync();
    expect(result.status, JSON.stringify(result)).toBe("synced");
    expect(result.downloaded).toBe(0);
    expect(session.rebuildIndex).not.toHaveBeenCalled();
    service.close();
  });

  it("skips the rebuild entirely when [daemon] enabled is false", async () => {
    const server = fakeServer({
      status: { [REMOTE_HOST]: { history: 0 } },
      records: [remoteDeleteRecord()],
    });
    seedPlaintextRow();
    const { probe, session } = verifiedDaemonProbe();
    const service = createSyncService({
      ...serviceDeps(server),
      probeDaemon: probe,
    });

    const result = await service.manualSync();
    expect(result.status, JSON.stringify(result)).toBe("synced");
    expect(result.downloaded).toBe(1);
    expect(session.rebuildIndex).not.toHaveBeenCalled();
    service.close();
  });

  it("treats an unverifiable daemon as a skip, never a sync failure", async () => {
    enableDaemonConfig();
    const server = fakeServer({
      status: { [REMOTE_HOST]: { history: 0 } },
      records: [remoteDeleteRecord()],
    });
    seedPlaintextRow();
    const service = createSyncService(
      daemonDeps(server, unreachableDaemonProbe()),
    );

    const result = await service.manualSync();
    expect(result.status, JSON.stringify(result)).toBe("synced");
    expect(result.downloaded).toBe(1);
    service.close();
  });

  it("treats a RebuildIndex RPC error as a warning, never a sync failure", async () => {
    enableDaemonConfig();
    const server = fakeServer({
      status: { [REMOTE_HOST]: { history: 0 } },
      records: [remoteDeleteRecord()],
    });
    seedPlaintextRow();
    const { probe, session } = verifiedDaemonProbe({
      rebuildIndex: vi.fn(async () => {
        throw new Error("rebuild timed out");
      }),
    });
    const logs: string[] = [];
    const service = createSyncService({
      ...daemonDeps(server, probe),
      log: (_level, message) => logs.push(message),
    });

    const result = await service.manualSync();
    expect(result.status, JSON.stringify(result)).toBe("synced");
    expect(result.downloaded).toBe(1);
    expect(logs.some((m) => m.includes("rebuild timed out"))).toBe(true);
    expect(session.close).toHaveBeenCalledTimes(1);
    service.close();
  });
});

describe("SyncService — extra_headers", () => {
  it("sends configured extra_headers on sync requests", async () => {
    const home = join(dir, "atuin-home-headers");
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, "config.toml"),
      '[extra_headers]\n"X-Team" = "blue"\n',
    );
    const server = fakeServer({});
    const seen: Record<string, string>[] = [];
    const baseFetch = server.fetch;
    const service = createSyncService({
      ...serviceDeps(server, { ATUIN_HOME: home }),
      fetch: async (url, init) => {
        seen.push(init.headers);
        return baseFetch(url, init);
      },
    });

    const result = await service.manualSync();
    expect(result.status, JSON.stringify(result)).toBe("synced");
    expect(seen.length).toBeGreaterThan(0);
    const first = seen[0]!;
    expect(first["X-Team"] ?? first["x-team"]).toBe("blue");
    service.close();
  });
});

describe("SyncService — packfile download end to end", () => {
  it("expands a remote packfile manifest into materialized history", async () => {
    // Remote: one packfile manifest covering history idx 0..=2 plus its
    // blob, and two loose history records at idx 3..=4 (mixed fixture).
    const packed = remotePackedHistory(0, 2);
    const loose = [3, 4].map((i) => remoteHistoryRecord(i));
    const server = fakeServer({
      status: {
        [REMOTE_HOST]: { packfile: packed.manifest.idx, history: 4 },
      },
      capabilities: {
        "sh.atuin.server/records.packfile": {
          version: 1,
          record_count: 100,
        },
      },
      records: [packed.manifestWire, ...loose],
      packfiles: { [packed.manifestId]: packed.blob },
    });

    const service = createSyncService(serviceDeps(server));
    const result = await service.manualSync();
    expect(result.status, JSON.stringify(result)).toBe("synced");

    // The blob was fetched once, through the presigned URL.
    expect(server.blobFetches).toEqual([packed.manifestId]);

    // Packed history is materialized: 3 expanded + 2 loose rows.
    expect(plaintextCount()).toBe(5);

    // 3 expanded ids + 1 manifest id + the loose page (short-page recovery
    // may repeat tail ids — upstream behaves the same).
    expect(result.downloaded).toBeGreaterThanOrEqual(6);
    service.close();
  });

  it("skips packfile ops entirely without the server capability", async () => {
    const packed = remotePackedHistory(0, 1);
    const server = fakeServer({
      status: { [REMOTE_HOST]: { packfile: packed.manifest.idx } },
      // No records.packfile capability advertised.
      records: [packed.manifestWire],
      packfiles: { [packed.manifestId]: packed.blob },
    });
    const service = createSyncService(serviceDeps(server));
    const result = await service.manualSync();
    expect(result.status, JSON.stringify(result)).toBe("synced");
    // The manifest syncs opaquely; the blob is never fetched.
    expect(server.blobFetches).toEqual([]);
    expect(plaintextCount()).toBe(0);
    service.close();
  });
});

describe("SyncService — packfile upload end to end", () => {
  const MANIFEST_ID = "00000000-0000-7000-8000-0000000000c1";
  const HISTORY_RECORD_ID = "11111111-1111-7111-8111-111111111111";

  function seedLocalPackfile(): void {
    pushLocalRecord(new Uint8Array([1, 2, 3]));
    pushLocalManifest(
      MANIFEST_ID,
      manifestBody({
        hostId: LOCAL_HOST,
        tag: "history",
        startIdx: 0,
        endIdx: 0,
      }),
    );
  }

  it("packs the covered history, uploads the blob, then posts the manifest", async () => {
    seedLocalPackfile();
    const server = fakeServer({
      capabilities: {
        "sh.atuin.server/records.packfile": {
          version: 1,
          record_count: 100,
        },
      },
    });

    const service = createSyncService(serviceDeps(server));
    const result = await service.manualSync();
    expect(result.status, JSON.stringify(result)).toBe("synced");
    expect(result.uploaded).toBe(2); // loose history + manifest

    // Descriptor -> presigned PUT -> confirm, all for the manifest id.
    expect(server.packfileUploads).toHaveLength(1);
    const upload = server.packfileUploads[0]!;
    expect(upload.manifestId).toBe(MANIFEST_ID);
    expect(upload.records).toEqual([HISTORY_RECORD_ID]);
    const blob = server.uploadedBlobs.get(MANIFEST_ID)!;
    expect(upload.packfileSizeBytes).toBe(blob.length);
    expect(server.packfileConfirms).toEqual([MANIFEST_ID]);

    // The blob unpacks through the download-side decoder to the covered
    // record's payload.
    const unpacked = unpackPackfileRecords(blob, KEY, {
      id: MANIFEST_ID,
      idx: 0,
      version: "v1",
      hostId: LOCAL_HOST,
      tag: "packfile",
    });
    expect(unpacked).toHaveLength(1);
    expect(unpacked[0]!.id).toBe(HISTORY_RECORD_ID);
    expect(unpacked[0]!.idx).toBe(0);
    const payload = decryptSync(
      unpacked[0]!.data,
      KEY,
      recordImplicitAssertion({
        id: HISTORY_RECORD_ID,
        idx: 0,
        version: "v2",
        tag: "history",
        host: LOCAL_HOST,
      }),
    );
    expect([...payload]).toEqual([1, 2, 3]);

    // Both the loose history record and the manifest were posted, and the
    // blob upload completed before the manifest post (upstream order).
    const postedTags = server.posted
      .flat()
      .map((r) => (r as { tag?: string }).tag);
    expect(postedTags).toContain("history");
    expect(postedTags).toContain("packfile");
    expect(server.events.indexOf(`put:${MANIFEST_ID}`)).toBeLessThan(
      server.events.indexOf(`post:${MANIFEST_ID}`),
    );
    service.close();
  });

  it("leaves the manifest local-only when the server lacks the capability", async () => {
    seedLocalPackfile();
    const server = fakeServer({}); // no capabilities advertised

    const service = createSyncService(serviceDeps(server));
    const result = await service.manualSync();
    expect(result.status, JSON.stringify(result)).toBe("synced");
    expect(result.uploaded).toBe(1); // loose history only

    expect(server.packfileUploads).toHaveLength(0);
    expect(server.uploadedBlobs.size).toBe(0);
    const postedTags = server.posted
      .flat()
      .map((r) => (r as { tag?: string }).tag);
    expect(postedTags).toContain("history");
    expect(postedTags).not.toContain("packfile");
    service.close();
  });
});

// ---------------------------------------------------------------------------
// Remote record builders
// ---------------------------------------------------------------------------

let remoteCounter = 0;
function remoteRecordId(): string {
  remoteCounter += 1;
  return `00000000-0000-7000-8000-${String(remoteCounter).padStart(12, "0")}`;
}

/** A wire-JSON history delete record for {@link HISTORY_ID}. */
function remoteDeleteRecord(): Record<string, unknown> {
  const id = remoteRecordId();
  const encrypted = encryptSync(
    serializeHistoryDeleteRecord(HISTORY_ID),
    KEY,
    recordImplicitAssertion({
      id,
      idx: 0,
      version: "v2",
      tag: "history",
      host: REMOTE_HOST,
    }),
  );
  return {
    id,
    idx: 0,
    host: { id: REMOTE_HOST, name: "" },
    // Wire form is a bare u64 JSON number (upstream serde), not a string.
    timestamp: 1_700_000_000_000_000_000,
    version: "v2",
    tag: "history",
    data: {
      data: encrypted.raw,
      content_encryption_key: encrypted.cek,
    },
  };
}

// ---------------------------------------------------------------------------
// Packfile remote builders
// ---------------------------------------------------------------------------

let packedCounter = 0;

function historyFields(suffix: string): HistoryRecordFields {
  packedCounter += 1;
  return {
    // History ids are simple (hyphen-less) UUIDs upstream.
    id: `${String(packedCounter).padStart(8, "0")}${"0".repeat(24)}`,
    timestampNs: 1_700_000_000_000_000_000n + BigInt(packedCounter),
    durationNs: 1n,
    exit: 0,
    command: `packed-cmd-${suffix}`,
    cwd: "/x",
    session: "s",
    cmdOrigin: "h:u",
    author: "u",
  };
}

/** A wire-JSON encrypted history record at `idx` on the remote host. */
function remoteHistoryRecord(idx: number): Record<string, unknown> {
  const id = remoteRecordId();
  const encrypted = encryptSync(
    serializeHistoryCreateRecord(historyFields(`loose-${idx}`)),
    KEY,
    recordImplicitAssertion({
      id,
      idx,
      version: "v2",
      tag: "history",
      host: REMOTE_HOST,
    }),
  );
  return {
    id,
    idx,
    host: { id: REMOTE_HOST, name: "" },
    timestamp: 1_700_000_000_000_000_000,
    version: "v2",
    tag: "history",
    data: {
      data: encrypted.raw,
      content_encryption_key: encrypted.cek,
    },
  };
}

/**
 * A remote packfile manifest covering history `start..=end` plus the blob
 * the presigned URL serves. The covered records carry real history payloads
 * so they materialize like loose downloads.
 */
function remotePackedHistory(
  start: number,
  end: number,
): {
  manifestId: string;
  manifest: { idx: number };
  manifestWire: Record<string, unknown>;
  blob: Uint8Array;
} {
  const manifestId = remoteRecordId();
  const blobRecords: BlobRecordFields[] = [];
  for (let idx = start; idx <= end; idx++) {
    blobRecords.push({
      id: remoteRecordId(),
      idx,
      hostId: REMOTE_HOST,
      timestampNs: 1_700_000_000_000_000_000n + BigInt(idx),
      version: "v2",
      tag: "history",
      payload: serializeHistoryCreateRecord(historyFields(`packed-${idx}`)),
    });
  }
  const blob = buildPackBlob(blobRecords, KEY, {
    id: manifestId,
    idx: 0,
    version: "v1",
    hostId: REMOTE_HOST,
    tag: "packfile",
  });
  return {
    manifestId,
    manifest: { idx: 0 },
    manifestWire: {
      id: manifestId,
      idx: 0,
      host: { id: REMOTE_HOST, name: "" },
      timestamp: 1_700_000_000_000_000_000,
      version: "v1",
      tag: "packfile",
      data: {
        data: manifestBody({
          hostId: REMOTE_HOST,
          tag: "history",
          startIdx: start,
          endIdx: end,
        }),
        content_encryption_key: "",
      },
    },
    blob,
  };
}
