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
  recordImplicitAssertion,
  unpackEncryptedData,
} from "../crypto/envelope";
import { decodeHistoryRecord } from "./record";
import {
  createHistoryDeleter,
  createNodeHistoryDeleteDeps,
  type HistoryDeleteDeps,
  type HistoryDeleter,
} from "./delete";
import {
  createHistoryMaterializer,
  PendingHistoryRecords,
} from "./materialize";
import {
  createNodeMetaDeps,
  META_KEY_SESSION,
  openMetaStore,
} from "../state/meta";
import { BACKUP_DIR_NAME } from "../state/backup";
import { createNodeRecordsStoreDeps, openRecordsStore } from "../records/store";
import {
  notRunningDaemonProbe,
  unreachableDaemonProbe,
  verifiedDaemonProbe,
} from "../../test/fake-daemon";
import {
  createNodeHistoryWriterDeps,
  openHistoryWriteStore,
  type HistoryWriteRow,
} from "./writer";

const NOW_NS = 1_700_000_000_000_000_000n;

/** Simple (hyphen-less) history ids, like upstream `HistoryId` Display. */
const ID_ONE = "0123456789abcdef0123456789abcdef";
const ID_TWO = "fedcba9876543210fedcba9876543210";
const ID_AGENT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const TEST_KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(0x42));

let dir: string;
let dataDir: string;
let now: bigint;
let idCounter: number;
const deleters: HistoryDeleter[] = [];

function makeDeps(
  overrides: Partial<HistoryDeleteDeps> = {},
): HistoryDeleteDeps {
  return createNodeHistoryDeleteDeps({
    env: { ATUIN_HOME: dir },
    homeDir: dir,
    cwd: dir,
    hostname: "testhost",
    username: "alice",
    nowNs: () => now,
    generateId: () =>
      `00000000-0000-7000-8000-${String(++idCounter).padStart(12, "0")}`,
    notify: () => undefined,
    pidAlive: () => false,
    ...overrides,
  });
}

function makeDeleter(
  overrides: Partial<HistoryDeleteDeps> = {},
): HistoryDeleter {
  const deleter = createHistoryDeleter({ deps: makeDeps(overrides) });
  deleters.push(deleter);
  return deleter;
}

/** Logged-in home: ATUIN_HOME/data with meta.db session + key file. */
function makeLoggedInHome(): void {
  dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const key = AtuinKey.fromBytes(new Uint8Array(32).fill(0x42));
  writeFileSync(join(dataDir, "key"), key.encode(), "utf8");
  const meta = openMetaStore(join(dataDir, "meta.db"), createNodeMetaDeps());
  meta.set(META_KEY_SESSION, "test-session-token");
  meta.close();
}

function writeConfig(toml: string): void {
  writeFileSync(join(dir, "config.toml"), toml, "utf8");
}

function writePidfile(pid: number, version = "18.30.0"): void {
  writeFileSync(
    join(dataDir, "atuin-daemon.pid"),
    `${pid}\nv1\n${JSON.stringify({ version, socket_path: "/tmp/atuin.sock" })}\n`,
    "utf8",
  );
}

function historyRow(overrides: Partial<HistoryWriteRow> = {}): HistoryWriteRow {
  return {
    id: ID_ONE,
    timestampNs: NOW_NS,
    durationNs: 1_000_000n,
    exit: 0,
    command: "git status",
    cwd: "/work/project",
    session: "session-1",
    cmdOrigin: "testhost:alice",
    author: "alice",
    shell: "bash",
    authorKind: 1,
    ...overrides,
  };
}

/** Seed plaintext `history.db` rows through the pinned write store. */
function seedHistoryRows(rows: HistoryWriteRow[]): void {
  const store = openHistoryWriteStore(
    join(dataDir, "history.db"),
    createNodeHistoryWriterDeps(),
  );
  try {
    for (const row of rows) store.insertOrIgnore(row);
  } finally {
    store.close();
  }
}

function plaintextIds(): string[] {
  const path = join(dataDir, "history.db");
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true, readBigInts: true });
  try {
    const rows = db
      .prepare("SELECT id FROM history ORDER BY timestamp")
      .all() as Record<string, unknown>[];
    return rows.map((row) => String(row["id"]));
  } finally {
    db.close();
  }
}

interface StoreRecordRow {
  id: string;
  idx: number;
  host: string;
  tag: string;
  version: string;
}

function storeRows(): StoreRecordRow[] {
  const path = join(dataDir, "records.db");
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true, readBigInts: true });
  try {
    const rows = db
      .prepare("SELECT id, idx, host, tag, version FROM store ORDER BY idx")
      .all() as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row["id"]),
      idx: Number(row["idx"]),
      host: String(row["host"]),
      tag: String(row["tag"]),
      version: String(row["version"]),
    }));
  } finally {
    db.close();
  }
}

/** Decrypt + decode every `history`-tag store row's payload. */
function decodedStorePayloads(): { kind: string; historyId?: string }[] {
  const path = join(dataDir, "records.db");
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true, readBigInts: true });
  try {
    const rows = db
      .prepare("SELECT id, idx, host, tag, version, data, cek FROM store")
      .all() as Record<string, unknown>[];
    const out: { kind: string; historyId?: string }[] = [];
    for (const row of rows) {
      if (row["tag"] !== "history") continue;
      const packed = unpackEncryptedData({
        data: row["data"] as Uint8Array,
        cek: row["cek"] as Uint8Array,
      });
      const payload = decryptSync(
        { raw: packed.raw, cek: packed.cek },
        TEST_KEY,
        recordImplicitAssertion({
          id: String(row["id"]),
          idx: Number(row["idx"]),
          version: String(row["version"]),
          tag: "history",
          host: String(row["host"]),
        }),
      );
      const decoded = decodeHistoryRecord(payload, String(row["version"]));
      out.push(
        decoded.kind === "delete"
          ? { kind: "delete", historyId: decoded.historyId }
          : { kind: "create" },
      );
    }
    return out;
  } finally {
    db.close();
  }
}

function backupComplete(): boolean {
  return existsSync(join(dataDir, BACKUP_DIR_NAME, "COMPLETE"));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-delete-"));
  now = NOW_NS;
  idCounter = 0;
});

afterEach(() => {
  for (const deleter of deleters.splice(0)) deleter.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("createHistoryDeleter — gating", () => {
  it("is disabled when meta.db does not exist", async () => {
    dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const deleter = makeDeleter();
    expect(deleter.status).toBe("disabled");
    expect(deleter.detail).toContain("meta.db");
    expect(await deleter.deleteEntry(ID_ONE)).toEqual({
      status: "unavailable",
      detail: expect.stringContaining("meta.db"),
    });
  });

  it("is disabled when meta.db has no session", () => {
    dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const meta = openMetaStore(join(dataDir, "meta.db"), createNodeMetaDeps());
    meta.close();
    const deleter = makeDeleter();
    expect(deleter.status).toBe("disabled");
    expect(deleter.detail).toContain("session");
  });

  it("is disabled when the key file is missing", () => {
    dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const meta = openMetaStore(join(dataDir, "meta.db"), createNodeMetaDeps());
    meta.set(META_KEY_SESSION, "token");
    meta.close();
    const deleter = makeDeleter();
    expect(deleter.status).toBe("disabled");
    expect(deleter.detail).toContain("key");
  });

  it("is disabled when db_path is not a file location", () => {
    makeLoggedInHome();
    writeConfig('db_path = ":memory:"');
    const deleter = makeDeleter();
    expect(deleter.status).toBe("disabled");
    expect(deleter.detail).toContain("memory");
  });
});

describe("HistoryDeleter.deleteEntry", () => {
  it("appends the encrypted tombstone first, then removes exactly one plaintext row", async () => {
    makeLoggedInHome();
    seedHistoryRows([
      historyRow({ id: ID_ONE, command: "git status" }),
      historyRow({
        id: ID_TWO,
        command: "npm test",
        timestampNs: NOW_NS + 1n,
      }),
    ]);
    const deleter = makeDeleter();
    expect(deleter.status).toBe("ready");

    const outcome = await deleter.deleteEntry(ID_ONE);
    expect(outcome).toEqual({ status: "deleted" });

    // Exactly one execution row removed; the other is untouched.
    expect(plaintextIds()).toEqual([ID_TWO]);

    // The authoritative tombstone landed in records.db: one history-tag
    // record whose decrypted payload is a Delete for the simple history id.
    const rows = storeRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tag).toBe("history");
    expect(rows[0]!.version).toBe("v2");
    expect(decodedStorePayloads()).toEqual([
      { kind: "delete", historyId: ID_ONE },
    ]);

    // First mutating write backed up pre-existing state.
    expect(backupComplete()).toBe(true);
  });

  it("deletes agent-authored rows too", async () => {
    makeLoggedInHome();
    seedHistoryRows([
      historyRow({
        id: ID_AGENT,
        command: "rm -rf build",
        author: "pi",
        authorKind: 2,
      }),
    ]);
    const deleter = makeDeleter();
    expect(await deleter.deleteEntry(ID_AGENT)).toEqual({ status: "deleted" });
    expect(plaintextIds()).toEqual([]);
    expect(decodedStorePayloads()).toEqual([
      { kind: "delete", historyId: ID_AGENT },
    ]);
  });

  it("accepts hyphenated ids and writes the simple wire form", async () => {
    makeLoggedInHome();
    seedHistoryRows([historyRow({ id: ID_ONE })]);
    const deleter = makeDeleter();
    const hyphenated = `${ID_ONE.slice(0, 8)}-${ID_ONE.slice(8, 12)}-${ID_ONE.slice(12, 16)}-${ID_ONE.slice(16, 20)}-${ID_ONE.slice(20)}`;
    expect(await deleter.deleteEntry(hyphenated)).toEqual({
      status: "deleted",
    });
    expect(plaintextIds()).toEqual([]);
    expect(decodedStorePayloads()).toEqual([
      { kind: "delete", historyId: ID_ONE },
    ]);
  });

  it("fails without writing when the id is not a UUID", async () => {
    makeLoggedInHome();
    seedHistoryRows([historyRow({ id: ID_ONE })]);
    const deleter = makeDeleter();
    const outcome = await deleter.deleteEntry("not-a-uuid");
    expect(outcome.status).toBe("failed");
    expect(plaintextIds()).toEqual([ID_ONE]);
    expect(storeRows()).toHaveLength(0);
  });

  it("tombstones a row that has no local plaintext (remote-only delete propagates)", async () => {
    makeLoggedInHome();
    const deleter = makeDeleter();
    expect(await deleter.deleteEntry(ID_ONE)).toEqual({ status: "deleted" });
    expect(plaintextIds()).toEqual([]);
    expect(decodedStorePayloads()).toEqual([
      { kind: "delete", historyId: ID_ONE },
    ]);
  });
});

describe("HistoryDeleter.deleteEntry — daemon coexistence", () => {
  function daemonConfig(): void {
    writeConfig("[daemon]\nenabled = true\n");
  }

  it("routes the delete through DeleteHistory when a verified daemon answers", async () => {
    makeLoggedInHome();
    daemonConfig();
    seedHistoryRows([historyRow({ id: ID_ONE })]);
    const { probe, session } = verifiedDaemonProbe();
    const deleter = makeDeleter({ probeDaemon: probe });

    const outcome = await deleter.deleteEntry(ID_ONE);
    expect(outcome).toEqual({ status: "deleted" });

    // The daemon owns the mutation: the hyphenated id went over IPC and
    // the session was closed afterwards. No local tombstone or plaintext
    // write happened — the daemon's own store pipeline handles both.
    const hyphenated = `${ID_ONE.slice(0, 8)}-${ID_ONE.slice(8, 12)}-${ID_ONE.slice(12, 16)}-${ID_ONE.slice(16, 20)}-${ID_ONE.slice(20)}`;
    expect(session.deleteHistory).toHaveBeenCalledTimes(1);
    expect(session.deleteHistory).toHaveBeenCalledWith([hyphenated]);
    expect(session.close).toHaveBeenCalledTimes(1);
    expect(plaintextIds()).toEqual([ID_ONE]);
    expect(storeRows()).toHaveLength(0);
  });

  it("reports a daemon DeleteHistory RPC failure without local fallback", async () => {
    makeLoggedInHome();
    daemonConfig();
    seedHistoryRows([historyRow({ id: ID_ONE })]);
    const { probe, session } = verifiedDaemonProbe({
      deleteHistory: vi.fn(async () => {
        throw new Error("daemon exploded");
      }),
    });
    const deleter = makeDeleter({ probeDaemon: probe });

    const outcome = await deleter.deleteEntry(ID_ONE);
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.detail).toContain("daemon exploded");
    }
    // No local mutation: upstream propagates daemon errors, no fallback.
    expect(plaintextIds()).toEqual([ID_ONE]);
    expect(storeRows()).toHaveLength(0);
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  it("fails closed when daemon IPC is enabled but unverifiable", async () => {
    makeLoggedInHome();
    daemonConfig();
    seedHistoryRows([historyRow({ id: ID_ONE })]);
    const deleter = makeDeleter({ probeDaemon: unreachableDaemonProbe() });

    const outcome = await deleter.deleteEntry(ID_ONE);
    expect(outcome.status).toBe("blocked");
    if (outcome.status === "blocked") {
      expect(outcome.detail).toContain("atuin daemon stop");
      expect(outcome.detail).toContain("atuin history delete");
    }
    // Nothing was mutated: plaintext stays, no tombstone was appended.
    expect(plaintextIds()).toEqual([ID_ONE]);
    expect(storeRows()).toHaveLength(0);
  });

  it("fails closed when the probe itself throws", async () => {
    makeLoggedInHome();
    daemonConfig();
    seedHistoryRows([historyRow({ id: ID_ONE })]);
    const deleter = makeDeleter({
      probeDaemon: async () => {
        throw new Error("probe exploded");
      },
    });

    const outcome = await deleter.deleteEntry(ID_ONE);
    expect(outcome.status).toBe("blocked");
    expect(plaintextIds()).toEqual([ID_ONE]);
    expect(storeRows()).toHaveLength(0);
  });

  it("fails closed when IPC finds nothing but the pidfile pid is alive", async () => {
    makeLoggedInHome();
    daemonConfig();
    writePidfile(4242);
    seedHistoryRows([historyRow({ id: ID_ONE })]);
    const deleter = makeDeleter({
      pidAlive: () => true,
      probeDaemon: notRunningDaemonProbe(),
    });

    const outcome = await deleter.deleteEntry(ID_ONE);
    expect(outcome.status).toBe("blocked");
    if (outcome.status === "blocked") {
      expect(outcome.detail).toContain("pid 4242");
    }
    expect(plaintextIds()).toEqual([ID_ONE]);
    expect(storeRows()).toHaveLength(0);
  });

  it("fails closed when the pidfile liveness probe throws", async () => {
    makeLoggedInHome();
    daemonConfig();
    writePidfile(4242);
    seedHistoryRows([historyRow({ id: ID_ONE })]);
    const deleter = makeDeleter({
      pidAlive: () => {
        throw new Error("probe failed");
      },
      probeDaemon: notRunningDaemonProbe(),
    });

    const outcome = await deleter.deleteEntry(ID_ONE);
    expect(outcome.status).toBe("blocked");
    expect(plaintextIds()).toEqual([ID_ONE]);
    expect(storeRows()).toHaveLength(0);
  });

  it("fails closed when the pidfile cannot be parsed", async () => {
    makeLoggedInHome();
    daemonConfig();
    writeFileSync(join(dataDir, "atuin-daemon.pid"), "garbage\n", "utf8");
    seedHistoryRows([historyRow({ id: ID_ONE })]);
    const deleter = makeDeleter({
      pidAlive: () => true,
      probeDaemon: notRunningDaemonProbe(),
    });

    const outcome = await deleter.deleteEntry(ID_ONE);
    expect(outcome.status).toBe("blocked");
    expect(plaintextIds()).toEqual([ID_ONE]);
    expect(storeRows()).toHaveLength(0);
  });

  it("deletes directly when IPC verifies no daemon and the pidfile is stale", async () => {
    makeLoggedInHome();
    daemonConfig();
    writePidfile(4242);
    seedHistoryRows([historyRow({ id: ID_ONE })]);
    const deleter = makeDeleter({
      pidAlive: () => false,
      probeDaemon: notRunningDaemonProbe(),
    });

    expect(await deleter.deleteEntry(ID_ONE)).toEqual({ status: "deleted" });
    expect(plaintextIds()).toEqual([]);
    expect(decodedStorePayloads()).toEqual([
      { kind: "delete", historyId: ID_ONE },
    ]);
  });

  it("deletes directly when IPC verifies no daemon and no pidfile exists", async () => {
    makeLoggedInHome();
    daemonConfig();
    seedHistoryRows([historyRow({ id: ID_ONE })]);
    const deleter = makeDeleter({
      pidAlive: () => true,
      probeDaemon: notRunningDaemonProbe(),
    });

    expect(await deleter.deleteEntry(ID_ONE)).toEqual({ status: "deleted" });
    expect(plaintextIds()).toEqual([]);
  });

  it("ignores a stray daemon process when [daemon] enabled is false", async () => {
    makeLoggedInHome();
    writePidfile(4242);
    seedHistoryRows([historyRow({ id: ID_ONE })]);
    const probe = vi.fn(unreachableDaemonProbe());
    const deleter = makeDeleter({ pidAlive: () => true, probeDaemon: probe });

    expect(await deleter.deleteEntry(ID_ONE)).toEqual({ status: "deleted" });
    expect(plaintextIds()).toEqual([]);
    // The gate exits before probing: a disabled daemon never costs IPC.
    expect(probe).not.toHaveBeenCalled();
  });

  it("falls back to the pidfile heuristic when no probe is configured", async () => {
    makeLoggedInHome();
    daemonConfig();
    writePidfile(4242);
    seedHistoryRows([historyRow({ id: ID_ONE })]);
    const deps = makeDeps({ pidAlive: () => true });
    delete deps.probeDaemon;
    const deleter = createHistoryDeleter({ deps });
    deleters.push(deleter);

    const outcome = await deleter.deleteEntry(ID_ONE);
    expect(outcome.status).toBe("blocked");
    expect(plaintextIds()).toEqual([ID_ONE]);
    expect(storeRows()).toHaveLength(0);
  });
});

describe("HistoryDeleter — crash-safe ordering", () => {
  it("keeps the tombstone pending for reconciliation when plaintext removal fails", async () => {
    makeLoggedInHome();
    seedHistoryRows([historyRow({ id: ID_ONE })]);

    // Fault injection: every history.db open fails, so the record-first
    // tombstone lands but the plaintext removal cannot run — the crash
    // window the pending worklist exists for.
    const realOpen = createNodeHistoryWriterDeps().openDatabase;
    const deleter = makeDeleter({
      openDatabase: (path) => {
        if (path.endsWith("history.db")) {
          throw new Error("simulated history.db open failure");
        }
        return realOpen(path);
      },
    });

    const outcome = await deleter.deleteEntry(ID_ONE);
    expect(outcome.status).toBe("tombstoned");

    // The tombstone is durable and authoritative even though the plaintext
    // row could not be removed yet.
    expect(storeRows()).toHaveLength(1);
    expect(decodedStorePayloads()).toEqual([
      { kind: "delete", historyId: ID_ONE },
    ]);
    expect(plaintextIds()).toEqual([ID_ONE]);
    deleter.close();
    deleters.splice(deleters.indexOf(deleter), 1);

    // Startup-style reconciliation replays the pending tombstone and
    // converges the plaintext projection.
    const meta = openMetaStore(join(dataDir, "meta.db"), createNodeMetaDeps());
    const pending = new PendingHistoryRecords(meta);
    expect(pending.list()).toHaveLength(1);
    const records = openRecordsStore(
      join(dataDir, "records.db"),
      createNodeRecordsStoreDeps(),
    );
    const history = openHistoryWriteStore(
      join(dataDir, "history.db"),
      createNodeHistoryWriterDeps(),
    );
    try {
      const materializer = createHistoryMaterializer({
        records,
        history,
        pending,
        key: TEST_KEY,
      });
      const result = await materializer.reconcilePending();
      expect(result.applied).toBe(1);
      expect(plaintextIds()).toEqual([]);
      expect(pending.list()).toEqual([]);
    } finally {
      history.close();
      records.close();
      meta.close();
    }
  });
});
