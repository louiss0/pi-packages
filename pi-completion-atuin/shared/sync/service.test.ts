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
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AtuinKey } from "../crypto/key";
import {
  encryptSync,
  packEncryptedData,
  recordImplicitAssertion,
} from "../crypto/envelope";
import { serializeHistoryDeleteRecord } from "../history/record";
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
}

function jsonResponse(
  body: unknown,
  headers: Record<string, string> = {},
): SyncFetchResponse {
  return {
    status: 200,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}

/**
 * Remote state: `remoteIdx` maps (host,tag) -> highest served idx and
 * `remoteRecords` the wire JSON served by `/record/next`.
 */
function fakeServer(remote: {
  status?: Record<string, Record<string, number>>;
  records?: Record<string, unknown>[];
}): FakeServer {
  const state: FakeServer = {
    posted: [],
    nextCalls: 0,
    statusCalls: 0,
    fetch: async (url, init) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/api/v0/capabilities")) {
        return jsonResponse({ version: "1", capabilities: {} });
      }
      if (u.pathname.endsWith("/api/v0/record/next")) {
        state.nextCalls += 1;
        const start = Number(u.searchParams.get("start") ?? "0");
        const count = Number(u.searchParams.get("count") ?? "100");
        const all = (remote.records ?? []).filter(
          (r) => Number((r as { idx: number }).idx) >= start,
        );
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
        state.posted.push(JSON.parse(init.body ?? "[]"));
        return jsonResponse({});
      }
      return {
        status: 404,
        headers: { get: () => null },
        text: () => Promise.resolve("not found"),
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
