import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  daemonSocketCandidates,
  inspectAtuinState,
  parsePidfile,
  type AtuinInspectDeps,
} from "./inspect";
import {
  makeSqliteDb,
  openReadOnlySqlite,
  pinnedMigrationRows,
} from "../../test/sqlite-fixtures";
import type { AtuinBackend } from "../settings";

let home: string;
let atuinDir: string;
let dataDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "atuin-inspect-home-"));
  atuinDir = join(home, ".atuin");
  dataDir = join(atuinDir, "data");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function makeDeps(overrides: Partial<AtuinInspectDeps> = {}): AtuinInspectDeps {
  return {
    env: {},
    homeDir: home,
    cwd: home,
    exists: (path) => existsSync(path),
    readText,
    readBytes: (path) => {
      try {
        return readFileSync(path);
      } catch {
        return undefined;
      }
    },
    openSqlite: openReadOnlySqlite,
    pidAlive: (pid) => pid === process.pid,
    uid: 1000,
    isWindows: false,
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    ...overrides,
  };
}

function inspect(backend: AtuinBackend = "auto", deps = makeDeps()) {
  return inspectAtuinState({ backend, deps });
}

/** A pinned meta.db with real `meta` table rows. */
function makeMetaStore(path: string, entries: Record<string, string>): void {
  mkdirSync(dirname(path), { recursive: true });
  makeSqliteDb(path, "meta", { tables: [] });
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "CREATE TABLE meta (key TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0)",
    );
    const insert = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
    for (const [key, value] of Object.entries(entries)) {
      insert.run(key, value);
    }
  } finally {
    db.close();
  }
}

function makeAllStores(): void {
  mkdirSync(dataDir, { recursive: true });
  makeSqliteDb(join(dataDir, "history.db"), "history");
  makeSqliteDb(join(dataDir, "records.db"), "records");
  makeSqliteDb(join(dataDir, "meta.db"), "meta", { tables: [] });
  const db = new DatabaseSync(join(dataDir, "meta.db"));
  try {
    db.exec(
      "CREATE TABLE meta (key TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0)",
    );
  } finally {
    db.close();
  }
}

describe("inspectAtuinState — fresh missing state", () => {
  it("distinguishes missing stores from incompatible ones", () => {
    const snapshot = inspect();

    expect(snapshot.pinnedVersion).toBe("18.30.x");
    expect(snapshot.inspectedAt).toBe("2026-01-02T03:04:05.000Z");
    expect(snapshot.paths.atuinHome).toBe(atuinDir);
    expect(snapshot.paths.configFile).toBe(join(atuinDir, "config.toml"));
    expect(snapshot.paths.unconfiguredDataDir).toBe(dataDir);

    for (const kind of ["history", "records", "meta"] as const) {
      expect(snapshot.stores[kind].state).toBe("missing");
      expect(snapshot.stores[kind].writeCompatible).toBe(false);
    }

    expect(snapshot.auth.state).toBe("none");
    expect(snapshot.auth.loggedIn).toBe(false);
    expect(snapshot.key.state).toBe("missing");
    expect(snapshot.daemon.state).toBe("not-running");
    expect(snapshot.backend).toEqual({
      configured: "auto",
      resolved: "direct",
    });
    expect(snapshot.config.dataDir).toBe(dataDir);
    expect(snapshot.config.protocol).toBe("hub");
  });
});

describe("inspectAtuinState — existing compatible state", () => {
  it("reports compatible stores, legacy auth, and a present key", () => {
    mkdirSync(atuinDir, { recursive: true });
    writeFileSync(
      join(atuinDir, "config.toml"),
      'sync_address = "https://sync.example.com"\nsync_protocol = "legacy"\n',
    );
    makeAllStores();
    // meta.db session token → logged in via the legacy slot.
    const metaDb = new DatabaseSync(join(dataDir, "meta.db"));
    try {
      metaDb
        .prepare(
          "INSERT INTO meta (key, value) VALUES ('session', 'legacy-token')",
        )
        .run();
      metaDb
        .prepare(
          "INSERT INTO meta (key, value) VALUES ('host_id', 'host-uuid-1')",
        )
        .run();
    } finally {
      metaDb.close();
    }
    writeFileSync(join(dataDir, "key"), "a2V5");

    const snapshot = inspect();

    for (const kind of ["history", "records", "meta"] as const) {
      expect(snapshot.stores[kind].state).toBe("compatible");
      expect(snapshot.stores[kind].writeCompatible).toBe(true);
    }
    expect(snapshot.stores.history.schemaVersion).toBe(20261220000000);
    expect(snapshot.auth.state).toBe("legacy");
    expect(snapshot.auth.loggedIn).toBe(true);
    expect(snapshot.auth.hostId).toBe("host-uuid-1");
    expect(snapshot.key.state).toBe("present");
    expect(snapshot.config.syncAddress).toBe("https://sync.example.com");
    expect(snapshot.config.protocol).toBe("legacy");
  });
});

describe("inspectAtuinState — incompatible and unknown stores", () => {
  it("reports an outdated history.db as incompatible, not missing", () => {
    mkdirSync(dataDir, { recursive: true });
    makeSqliteDb(join(dataDir, "history.db"), "history", {
      migrations: pinnedMigrationRows("history").slice(0, 5),
    });

    const snapshot = inspect();
    expect(snapshot.stores.history.state).toBe("incompatible");
    expect(snapshot.stores.history.mismatch).toBe("outdated");
    expect(snapshot.stores.history.writeCompatible).toBe(false);
    expect(snapshot.stores.records.state).toBe("missing");
    expect(snapshot.stores.meta.state).toBe("missing");
    // meta missing → auth still resolvable as not-logged-in.
    expect(snapshot.auth.state).toBe("none");
  });

  it("reports a non-SQLite history.db as unknown (write-incompatible)", () => {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "history.db"), "definitely not sqlite");
    const snapshot = inspect();
    expect(snapshot.stores.history.state).toBe("unknown");
    expect(snapshot.stores.history.writeCompatible).toBe(false);
  });
});

describe("inspectAtuinState — auth variants", () => {
  it("reports hub auth for an atapi_ hub_session token", () => {
    mkdirSync(dataDir, { recursive: true });
    makeMetaStore(join(dataDir, "meta.db"), {
      hub_session: "atapi_secret_token",
      hub_user_id: "user-1",
    });
    const snapshot = inspect();
    expect(snapshot.auth.state).toBe("hub");
    expect(snapshot.auth.loggedIn).toBe(true);
    // The token value must never appear in the snapshot.
    expect(JSON.stringify(snapshot)).not.toContain("atapi_secret_token");
  });

  it("reports hub-cli auth for a CLI session token against the hub", () => {
    mkdirSync(dataDir, { recursive: true });
    makeMetaStore(join(dataDir, "meta.db"), { session: "cli-token" });
    const snapshot = inspect();
    expect(snapshot.auth.state).toBe("hub-cli");
    expect(snapshot.auth.loggedIn).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain("cli-token");
  });

  it("reports unknown auth when the protocol is invalid but sessions exist", () => {
    mkdirSync(atuinDir, { recursive: true });
    writeFileSync(join(atuinDir, "config.toml"), 'sync_protocol = "bogus"\n');
    mkdirSync(dataDir, { recursive: true });
    makeMetaStore(join(dataDir, "meta.db"), { session: "tok" });
    const snapshot = inspect();
    expect(snapshot.config.protocol).toBe("unknown");
    expect(snapshot.auth.state).toBe("unknown");
    expect(snapshot.auth.loggedIn).toBe(true);
  });

  it("reports sync_turned_off as a disabled sync choice", () => {
    mkdirSync(dataDir, { recursive: true });
    makeMetaStore(join(dataDir, "meta.db"), { sync_turned_off: "true" });
    const snapshot = inspect();
    expect(snapshot.auth.syncChoice).toBe("disabled");
  });
});

describe("inspectAtuinState — key and env", () => {
  it("flags secret env vars without capturing values", () => {
    mkdirSync(dataDir, { recursive: true });
    makeSqliteDb(join(dataDir, "meta.db"), "meta", { tables: [] });
    writeFileSync(join(dataDir, "key"), "a2V5");
    const snapshot = inspect(
      "auto",
      makeDeps({
        env: {
          ATUIN_SESSION: "session-id",
          ATUIN_API_TOKEN: "api-token",
          ATUIN_ENCRYPTION_KEY: "enc-key",
        },
      }),
    );
    expect(snapshot.environment.secrets).toEqual({
      session: true,
      apiToken: true,
      encryptionKey: true,
    });
    expect(snapshot.key.envOverride).toBe(true);
    expect(snapshot.key.state).toBe("present");
    expect(JSON.stringify(snapshot)).not.toContain("session-id");
    expect(JSON.stringify(snapshot)).not.toContain("api-token");
    expect(JSON.stringify(snapshot)).not.toContain("enc-key");
  });

  it("honors ATUIN_HOME for path resolution", () => {
    const customHome = join(home, "profiles", "work");
    mkdirSync(customHome, { recursive: true });
    const snapshot = inspect(
      "auto",
      makeDeps({ env: { ATUIN_HOME: customHome } }),
    );
    expect(snapshot.paths.atuinHome).toBe(customHome);
    expect(snapshot.paths.atuinHomeFromEnv).toBe(true);
    expect(snapshot.paths.configFile).toBe(join(customHome, "config.toml"));
    expect(snapshot.environment.atuinHome).toBe(true);
  });
});

describe("inspectAtuinState — daemon", () => {
  it("reports a live daemon from a v1 pidfile", () => {
    mkdirSync(dataDir, { recursive: true });
    const socketPath = join(atuinDir, "custom.sock");
    // Real daemons encode `socket_path` with upstream's AutoOsString
    // converter: `{"Utf8": "…"}`, not a bare string.
    writeFileSync(
      join(dataDir, "atuin-daemon.pid"),
      `${process.pid}\nv1\n${JSON.stringify({
        version: "18.30.0",
        socket_path: { Utf8: socketPath },
        program: { Utf8: "/usr/local/bin/atuin" },
      })}\n`,
    );
    const snapshot = inspect();
    expect(snapshot.daemon.state).toBe("running");
    expect(snapshot.daemon.pid).toBe(process.pid);
    expect(snapshot.daemon.version).toBe("18.30.0");
    expect(snapshot.daemon.socketPath).toBe(socketPath);
    expect(snapshot.daemon.socketExists).toBe(false);
  });

  it("reports a stale pidfile as not-running", () => {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "atuin-daemon.pid"), "424242\nv1\n{}\n");
    const snapshot = inspect();
    expect(snapshot.daemon.state).toBe("not-running");
    expect(snapshot.daemon.pid).toBe(424242);
  });

  it("parses the legacy pidfile format", () => {
    expect(parsePidfile(`${process.pid}\n18.29.0\n`)).toEqual({
      pid: process.pid,
      v1: false,
    });
    expect(parsePidfile("not-a-pid\nv1\n{}")).toBeUndefined();
  });

  it("decodes AutoOsString-encoded pidfile paths", () => {
    const pidfile = (socketPath: unknown) =>
      `${process.pid}\nv1\n${JSON.stringify({ socket_path: socketPath })}`;
    // The shape a real v18.30.x daemon writes.
    expect(
      parsePidfile(pidfile({ Utf8: "/tmp/atuin-1000/atuin.sock" })),
    ).toEqual({
      pid: process.pid,
      v1: true,
      socketPath: "/tmp/atuin-1000/atuin.sock",
    });
    // Bare strings (other writers) and null/absent values.
    expect(parsePidfile(pidfile("/tmp/bare.sock"))?.socketPath).toBe(
      "/tmp/bare.sock",
    );
    expect(parsePidfile(pidfile(null))?.socketPath).toBeUndefined();
    expect(
      parsePidfile(pidfile({ NonUtf8: { Unix: [47, 255] } }))?.socketPath,
    ).toBeUndefined();
  });
});

describe("inspectAtuinState — warnings", () => {
  it("warns about a shadowed legacy config", () => {
    mkdirSync(join(atuinDir), { recursive: true });
    writeFileSync(join(atuinDir, "config.toml"), "auto_sync = false\n");
    const legacyDir = join(home, ".config", "atuin");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "config.toml"), "auto_sync = true\n");

    const snapshot = inspect();
    expect(snapshot.paths.shadowedLegacyConfig).toBe(
      join(legacyDir, "config.toml"),
    );
    expect(snapshot.warnings.some((w) => w.includes("shadowed"))).toBe(true);
  });
});

describe("daemonSocketCandidates", () => {
  const env = { XDG_RUNTIME_DIR: "/run/user/1000" };

  it("prefers the configured socket path", () => {
    expect(
      daemonSocketCandidates({
        configuredSocketPath: "/custom/atuin.sock",
        systemdSocket: false,
        env,
        homeDir: "/home/u",
        uid: 1000,
      }),
    ).toEqual(["/custom/atuin.sock"]);
  });

  it("orders systemd, tmpdir, legacy, and envless candidates", () => {
    const candidates = daemonSocketCandidates({
      systemdSocket: true,
      env: { ...env, TMPDIR: "/var/tmp" },
      homeDir: "/home/u",
      uid: 1000,
    });
    // systemd runtime path first, then $TMPDIR primary; the legacy slot is
    // skipped because it duplicates the runtime path.
    expect(candidates[0]).toBe(join("/run/user/1000", "atuin.sock"));
    expect(candidates).toContain(join("/var/tmp", "atuin-1000", "atuin.sock"));
    expect(candidates).toContain(join("/tmp", "atuin-1000", "atuin.sock"));
    expect(candidates).not.toContain(
      join("/home/u", ".local", "share", "atuin", "atuin.sock"),
    );
  });

  it("uses the legacy data dir socket when no runtime dir exists", () => {
    const candidates = daemonSocketCandidates({
      systemdSocket: false,
      env: {},
      homeDir: "/home/u",
      uid: 1000,
    });
    expect(candidates).toEqual([
      join("/tmp", "atuin-1000", "atuin.sock"),
      join("/home/u", ".local", "share", "atuin", "atuin.sock"),
    ]);
  });
});
