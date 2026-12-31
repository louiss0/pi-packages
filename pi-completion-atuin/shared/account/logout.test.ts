import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AtuinKey } from "../crypto/key";
import { openReadOnlySqlite, makeSqliteDb } from "../../test/sqlite-fixtures";
import { baseSnapshot } from "../../test/snapshot-fixture";
import { verifiedDaemonProbe } from "../../test/fake-daemon";
import { createNodeMetaDeps, openMetaStore } from "../state/meta";
import type { AtuinStateSnapshot } from "../state/types";
import type { AtuinLogoutDeps } from "./logout";
import { runAtuinLogout } from "./logout";

const KEY_A = AtuinKey.fromBytes(new Uint8Array(32).fill(11));

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-logout-test-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// World harness
// ---------------------------------------------------------------------------

interface WorldOptions {
  authState?: AtuinStateSnapshot["auth"]["state"];
  daemonEnabled?: boolean;
  daemonState?: AtuinStateSnapshot["daemon"]["state"];
  /** Verified-IPC probe for the daemon coexistence guard (issue #68). */
  probeDaemon?: AtuinLogoutDeps["probeDaemon"];
  env?: Record<string, string | undefined>;
  /** Write a real history.db with the pinned schema + rows. */
  historyRows?: number;
  /** Write a records.db with the pinned schema (must survive logout). */
  records?: boolean;
  /** Make history.db incompatible (no _sqlx_migrations). */
  badHistory?: boolean;
}

function makeWorld(opts: WorldOptions = {}) {
  const configFile = join(dir, "config.toml");
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const keyPath = join(dataDir, "key");
  const metaPath = join(dataDir, "meta.db");
  const historyPath = join(dataDir, "history.db");
  const recordsPath = join(dataDir, "records.db");

  writeFileSync(configFile, 'sync_address = "https://sync.example.com"\n');

  const snapshot = (): AtuinStateSnapshot => {
    const base = baseSnapshot();
    return {
      ...base,
      paths: {
        ...base.paths,
        homeDir: dir,
        atuinHome: dir,
        configFile,
        configDir: dir,
        unconfiguredDataDir: dataDir,
      },
      config: {
        ...base.config,
        configFileExists: true,
        dataDir,
        dbPath: { kind: "file", path: historyPath },
        recordStorePath: { kind: "file", path: recordsPath },
        keyPath,
        metaDbPath: metaPath,
        daemonPidfilePath: join(dataDir, "atuin-daemon.pid"),
      },
      auth: {
        ...base.auth,
        state: opts.authState ?? "none",
        loggedIn: (opts.authState ?? "none") !== "none",
      },
      key: {
        ...base.key,
        path: keyPath,
        state: existsSync(keyPath) ? "present" : "missing",
        envOverride: opts.env?.["ATUIN_ENCRYPTION_KEY"] !== undefined,
      },
      daemon: {
        ...base.daemon,
        enabled: opts.daemonEnabled ?? false,
        state: opts.daemonState ?? "not-running",
      },
    };
  };

  const notifications: { message: string; level: string }[] = [];
  const metaDeps = createNodeMetaDeps();
  const deps: AtuinLogoutDeps = {
    env: (opts.env ?? {}) as Record<string, string | undefined>,
    exists: existsSync,
    mkdir: metaDeps.mkdir,
    openDatabase: metaDeps.openDatabase,
    removeFile: (path) => {
      rmSync(path);
    },
    notify: (message, level) => notifications.push({ message, level }),
    inspectState: snapshot,
    ...(opts.probeDaemon !== undefined
      ? { probeDaemon: opts.probeDaemon }
      : {}),
  };

  return {
    deps,
    notifications,
    paths: { configFile, keyPath, metaPath, historyPath, recordsPath, dataDir },
  };
}

/** Create meta.db with a legacy session + hub leftovers + sync flag. */
function seedMeta(path: string): void {
  const db = openMetaStore(path, createNodeMetaDeps());
  try {
    db.set("session", "sess-1");
    db.set("hub_session", "hub-1");
    db.set("hub_user_id", "user-1");
    db.set("host_id", "host-1");
    db.set("sync_turned_off", "1");
  } finally {
    db.close();
  }
}

function metaKeys(path: string): Record<string, string> {
  const db = openMetaStore(path, createNodeMetaDeps());
  try {
    const out: Record<string, string> = {};
    for (const key of [
      "session",
      "hub_session",
      "hub_user_id",
      "host_id",
      "sync_turned_off",
    ]) {
      const value = db.get(key);
      if (value !== undefined) out[key] = value;
    }
    return out;
  } finally {
    db.close();
  }
}

function seedHistory(path: string, rows: number, bad = false): void {
  if (bad) {
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TABLE history (id TEXT PRIMARY KEY, command TEXT)");
      const insert = db.prepare(
        "INSERT INTO history (id, command) VALUES (?,?)",
      );
      for (let i = 0; i < rows; i++) insert.run(`id-${i}`, `cmd-${i}`);
    } finally {
      db.close();
    }
    return;
  }
  makeSqliteDb(path, "history", { tables: [] });
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE history (
      id TEXT PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      duration INTEGER NOT NULL,
      exit INTEGER NOT NULL,
      command TEXT NOT NULL,
      cwd TEXT NOT NULL,
      session TEXT NOT NULL,
      hostname TEXT NOT NULL,
      deleted_at INTEGER,
      author TEXT,
      intent TEXT,
      shell TEXT,
      author_kind INTEGER
    )`);
    const insert = db.prepare(
      "INSERT INTO history (id, timestamp, duration, exit, command, cwd, session, hostname) VALUES (?,?,?,?,?,?,?,?)",
    );
    for (let i = 0; i < rows; i++) {
      insert.run(
        `id-${i}`,
        BigInt(1000 + i),
        0n,
        0,
        `cmd-${i}`,
        "/w",
        "s",
        "h",
      );
    }
  } finally {
    db.close();
  }
}

/** Row count — works on both the pinned and the "bad" history schema. */
function historyCount(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM history").get() as {
      n: number | bigint;
    };
    return Number(row.n);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runAtuinLogout", () => {
  it("deletes sessions, the key file, and plaintext history rows; preserves records", async () => {
    const w = makeWorld({
      authState: "legacy",
      historyRows: 3,
      records: true,
    });
    seedMeta(w.paths.metaPath);
    writeFileSync(w.paths.keyPath, KEY_A.encode());
    seedHistory(w.paths.historyPath, 3);
    makeSqliteDb(w.paths.recordsPath, "records", {
      tables: ["records", "store"],
    });
    const recordsBytes = readFileSync(w.paths.recordsPath);

    const result = await runAtuinLogout(w.deps);

    expect(result.sessionsRemoved).toBe(true);
    expect(result.keyRemoved).toBe(true);
    expect(result.historyRowsDeleted).toBe(3);
    expect(result.notes).toEqual([]);

    // Session keys gone; non-auth meta keys preserved.
    const keys = metaKeys(w.paths.metaPath);
    expect(keys["session"]).toBeUndefined();
    expect(keys["hub_session"]).toBeUndefined();
    expect(keys["hub_user_id"]).toBeUndefined();
    expect(keys["host_id"]).toBe("host-1");
    expect(keys["sync_turned_off"]).toBe("1");

    // Key file and plaintext rows gone; records.db untouched byte-for-byte.
    expect(existsSync(w.paths.keyPath)).toBe(false);
    expect(historyCount(w.paths.historyPath)).toBe(0);
    expect(readFileSync(w.paths.recordsPath)).toEqual(recordsBytes);
  });

  it("is destructive without confirmation even when not logged in", async () => {
    const w = makeWorld({ historyRows: 2 });
    writeFileSync(w.paths.keyPath, KEY_A.encode());
    seedHistory(w.paths.historyPath, 2);

    const result = await runAtuinLogout(w.deps);

    expect(result.sessionsRemoved).toBe(false);
    expect(result.keyRemoved).toBe(true);
    expect(result.historyRowsDeleted).toBe(2);
    expect(existsSync(w.paths.keyPath)).toBe(false);
  });

  it("handles a completely fresh state as a no-op", async () => {
    const w = makeWorld({});
    const result = await runAtuinLogout(w.deps);
    expect(result).toMatchObject({
      sessionsRemoved: false,
      keyRemoved: false,
      historyRowsDeleted: 0,
    });
    // meta.db must not be created just to delete nothing.
    expect(existsSync(w.paths.metaPath)).toBe(false);
  });

  it("fails closed when a verified enabled daemon is running", async () => {
    const w = makeWorld({
      authState: "legacy",
      daemonEnabled: true,
      daemonState: "running",
      historyRows: 1,
    });
    seedMeta(w.paths.metaPath);
    writeFileSync(w.paths.keyPath, KEY_A.encode());
    seedHistory(w.paths.historyPath, 1);

    await expect(runAtuinLogout(w.deps)).rejects.toMatchObject({
      code: "account.daemon-active",
    });

    // Nothing was deleted.
    expect(metaKeys(w.paths.metaPath)["session"]).toBe("sess-1");
    expect(existsSync(w.paths.keyPath)).toBe(true);
    expect(historyCount(w.paths.historyPath)).toBe(1);
  });

  it("fails closed when verified IPC finds a daemon the heuristic missed", async () => {
    const { probe, session } = verifiedDaemonProbe();
    const w = makeWorld({
      authState: "legacy",
      daemonEnabled: true,
      daemonState: "not-running",
      probeDaemon: probe,
      historyRows: 1,
    });
    seedMeta(w.paths.metaPath);
    writeFileSync(w.paths.keyPath, KEY_A.encode());
    seedHistory(w.paths.historyPath, 1);

    await expect(runAtuinLogout(w.deps)).rejects.toMatchObject({
      code: "account.daemon-active",
    });
    expect(session.close).toHaveBeenCalled();

    // Nothing was deleted.
    expect(metaKeys(w.paths.metaPath)["session"]).toBe("sess-1");
    expect(existsSync(w.paths.keyPath)).toBe(true);
    expect(historyCount(w.paths.historyPath)).toBe(1);
  });

  it("warns but proceeds when the daemon is enabled yet not running", async () => {
    const w = makeWorld({
      authState: "legacy",
      daemonEnabled: true,
      daemonState: "not-running",
      historyRows: 1,
    });
    seedMeta(w.paths.metaPath);
    writeFileSync(w.paths.keyPath, KEY_A.encode());
    seedHistory(w.paths.historyPath, 1);

    const result = await runAtuinLogout(w.deps);
    expect(result.sessionsRemoved).toBe(true);
    expect(
      w.notifications.some(
        (n) => n.level === "info" && n.message.includes("daemon"),
      ),
    ).toBe(true);
  });

  it("aborts everything when history.db fails pinned-schema verification", async () => {
    const w = makeWorld({ authState: "legacy", badHistory: true });
    seedMeta(w.paths.metaPath);
    writeFileSync(w.paths.keyPath, KEY_A.encode());
    seedHistory(w.paths.historyPath, 5, true);

    await expect(runAtuinLogout(w.deps)).rejects.toMatchObject({
      code: "account.local-state",
    });

    // Fail closed: no partial logout — sessions, key, and rows all remain.
    expect(metaKeys(w.paths.metaPath)["session"]).toBe("sess-1");
    expect(existsSync(w.paths.keyPath)).toBe(true);
    expect(historyCount(w.paths.historyPath)).toBe(5);
  });

  it("reports when ATUIN_ENCRYPTION_KEY still supplies a key", async () => {
    const w = makeWorld({ env: { ATUIN_ENCRYPTION_KEY: KEY_A.encode() } });
    writeFileSync(w.paths.keyPath, KEY_A.encode());

    const result = await runAtuinLogout(w.deps);

    expect(result.keyRemoved).toBe(true);
    expect(result.encryptionKeyEnvStillSet).toBe(true);
    expect(
      w.notifications.some(
        (n) =>
          n.level === "warning" && n.message.includes("ATUIN_ENCRYPTION_KEY"),
      ),
    ).toBe(true);
  });

  it("surfaces meta.db schema failures without deleting anything", async () => {
    const w = makeWorld({ authState: "legacy", historyRows: 1 });
    // Corrupt meta.db: valid SQLite, wrong schema.
    const badMeta = new DatabaseSync(w.paths.metaPath);
    badMeta.exec("CREATE TABLE meta (key TEXT)");
    badMeta.close();
    writeFileSync(w.paths.keyPath, KEY_A.encode());
    seedHistory(w.paths.historyPath, 1);

    await expect(runAtuinLogout(w.deps)).rejects.toMatchObject({
      code: "account.meta",
    });
    expect(existsSync(w.paths.keyPath)).toBe(true);
    expect(historyCount(w.paths.historyPath)).toBe(1);
  });
});
