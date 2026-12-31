import {
  existsSync,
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
import {
  encryptSync,
  encryptedDataToJson,
  recordImplicitAssertion,
} from "../crypto/envelope";
import { openReadOnlySqlite, makeSqliteDb } from "../../test/sqlite-fixtures";
import { baseSnapshot } from "../../test/snapshot-fixture";
import { createNodeMetaDeps, openMetaStore } from "../state/meta";
import type { AtuinStateSnapshot } from "../state/types";
import type { HttpFetch, HttpResponse } from "./http";
import {
  planKeyPersist,
  runLegacyLogin,
  type AtuinLoginDeps,
  type LoginPrompts,
} from "./login";
import { createNodeBackupDeps } from "../state/backup";
import {
  notRunningDaemonProbe,
  unreachableDaemonProbe,
  verifiedDaemonProbe,
} from "../../test/fake-daemon";

const KEY_A = AtuinKey.fromBytes(new Uint8Array(32).fill(11));
const KEY_B = AtuinKey.fromBytes(new Uint8Array(32).fill(22));
const GENERATED_KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(33));

const HOST = "123e4567-e89b-42d3-a456-426614174000";
const REC_ID = "223e4567-e89b-42d3-a456-426614174001";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-login-test-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// World harness
// ---------------------------------------------------------------------------

interface WorldOptions {
  configText?: string;
  env?: Record<string, string | undefined>;
  authState?: AtuinStateSnapshot["auth"]["state"];
  daemonEnabled?: boolean;
  daemonState?: AtuinStateSnapshot["daemon"]["state"];
  /** Verified-IPC probe for the daemon coexistence guard (issue #68). */
  probeDaemon?: AtuinLoginDeps["probeDaemon"];
  syncAddress?: string;
  syncProtocol?: "auto" | "hub" | "legacy" | "unknown";
  protocol?: AtuinStateSnapshot["config"]["protocol"];
  envOverrides?: string[];
}

function makeWorld(opts: WorldOptions = {}) {
  const configFile = join(dir, "config.toml");
  const dataDir = dir;
  const keyPath = join(dir, "key");
  const metaPath = join(dir, "meta.db");
  const recordsPath = join(dir, "records.db");

  let configText = opts.configText ?? "";
  writeFileSync(configFile, configText);

  const readConfigValue = (key: string): string | undefined => {
    const re = new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, "m");
    return re.exec(configText)?.[1];
  };

  const effectiveAddress = () =>
    opts.env?.["ATUIN_SYNC_ADDRESS"] ??
    readConfigValue("sync_address") ??
    "https://api.atuin.sh";
  const effectiveProtocolRaw = () =>
    opts.env?.["ATUIN_SYNC_PROTOCOL"] ??
    readConfigValue("sync_protocol") ??
    "auto";
  const isOfficial = (addr: string) => addr.includes("atuin.sh");
  const effectiveProtocol = (): AtuinStateSnapshot["config"]["protocol"] => {
    if (opts.protocol !== undefined) return opts.protocol;
    const raw = effectiveProtocolRaw();
    if (raw === "hub") return "hub";
    if (raw === "legacy") return "legacy";
    if (raw === "auto")
      return isOfficial(effectiveAddress()) ? "hub" : "legacy";
    return "unknown";
  };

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
        configFileExists: existsSync(configFile),
        dataDir,
        dbPath: { kind: "file", path: join(dir, "history.db") },
        recordStorePath: { kind: "file", path: recordsPath },
        keyPath,
        metaDbPath: metaPath,
        daemonPidfilePath: join(dir, "atuin-daemon.pid"),
        syncAddress: opts.syncAddress ?? effectiveAddress(),
        syncAddressValid: true,
        syncProtocol: effectiveProtocolRaw() as
          | "auto"
          | "hub"
          | "legacy"
          | "unknown",
        protocol: effectiveProtocol(),
        officialServer: isOfficial(effectiveAddress()),
        envOverrides: opts.envOverrides ?? [],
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
      },
      daemon: {
        ...base.daemon,
        enabled: opts.daemonEnabled ?? false,
        state: opts.daemonState ?? "not-running",
      },
    };
  };

  // -- prompts ---------------------------------------------------------
  const notifications: { message: string; level: string }[] = [];
  const selectCalls: string[] = [];
  const queues = {
    text: [] as (string | undefined)[],
    secret: [] as (string | undefined)[],
    select: [] as (string | undefined)[],
  };
  const prompts: LoginPrompts = {
    notify: (message, level) => notifications.push({ message, level }),
    text: async () => queues.text.shift(),
    secret: async () => queues.secret.shift(),
    select: async (input) => {
      selectCalls.push(input.title);
      return queues.select.shift();
    },
  };

  // -- fetch -----------------------------------------------------------
  const fetchCalls: { url: string; method: string; body?: string }[] = [];
  const server = {
    loginStatus: 200,
    loginBody: { session: "sess-token-1", auth: "cli" } as unknown,
    recordIndex: { hosts: {} } as unknown,
    recordPage: [] as unknown[],
    recordNextCalls: 0,
    /** Throw on record/next calls after this many succeed. */
    failRecordNextAfter: undefined as number | undefined,
  };
  const fetchImpl: HttpFetch = async (url, init) => {
    fetchCalls.push({
      url,
      method: init.method,
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    const u = new URL(url);
    let body: unknown;
    if (u.pathname.endsWith("/login")) {
      body = server.loginBody;
    } else if (u.pathname.endsWith("/api/v0/record/next")) {
      server.recordNextCalls += 1;
      if (
        server.failRecordNextAfter !== undefined &&
        server.recordNextCalls > server.failRecordNextAfter
      ) {
        throw new Error("record/next unavailable");
      }
      body = server.recordPage;
    } else if (u.pathname.endsWith("/api/v0/record")) {
      body = server.recordIndex;
    } else {
      throw new Error(`unexpected fetch ${url}`);
    }
    const status = u.pathname.endsWith("/login") ? server.loginStatus : 200;
    const response: HttpResponse = {
      status,
      headers: { get: (n) => (n === "atuin-version" ? "18.30.0" : null) },
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
    return response;
  };

  const metaDeps = createNodeMetaDeps();
  const deps: AtuinLoginDeps = {
    env: (opts.env ?? {}) as Record<string, string | undefined>,
    exists: existsSync,
    readText: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return undefined;
      }
    },
    writeTextFile: (path, content) => {
      writeFileSync(path, content);
      if (path === configFile) configText = content;
    },
    makeDir: metaDeps.mkdir,
    openDatabase: metaDeps.openDatabase,
    openSqlite: openReadOnlySqlite,
    fetch: fetchImpl,
    prompts,
    inspectState: snapshot,
    backup: createNodeBackupDeps(),
    randomBytes: (n) => GENERATED_KEY.asBytes().slice(0, n),
    ...(opts.probeDaemon !== undefined
      ? { probeDaemon: opts.probeDaemon }
      : {}),
  };

  return {
    deps,
    queues,
    prompts,
    notifications,
    selectCalls,
    fetchCalls,
    server,
    paths: { configFile, keyPath, metaPath, recordsPath, dataDir },
    configText: () => configText,
  };
}

function encryptedRemoteRecord(key: AtuinKey) {
  const assertion = recordImplicitAssertion({
    id: REC_ID,
    idx: 0,
    version: "v1",
    tag: "history",
    host: HOST,
  });
  const encrypted = encryptSync(new TextEncoder().encode("x"), key, assertion);
  const wire = JSON.parse(encryptedDataToJson(encrypted)) as Record<
    string,
    unknown
  >;
  return {
    id: REC_ID,
    idx: 0,
    host: { id: HOST, name: "h" },
    version: "v1",
    tag: "history",
    timestamp: 1,
    data: wire,
  };
}

function metaSession(path: string): string | undefined {
  const db = openMetaStore(path, createNodeMetaDeps());
  try {
    return db.get("session");
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runLegacyLogin", () => {
  it("happy path: self-hosted legacy login generates and stores a verified key", async () => {
    const w = makeWorld({
      configText: '# my config\nsync_address = "https://old.example.com"\n',
    });
    w.queues.select.push("custom", "legacy");
    w.queues.text.push("https://sync.example.com", "alice");
    w.queues.secret.push("pw", ""); // password, then blank → generate

    const result = await runLegacyLogin(w.deps, {});

    expect(result.protocol).toBe("legacy");
    expect(result.server).toBe("sync.example.com");
    expect(result.key).toBe("generated");
    expect(result.keyVerified).toBe("remote");
    expect(result.configChanged).toBe(true);

    // Config rewritten with the new address, comment preserved. `auto`
    // already infers legacy for a self-hosted server, so no explicit
    // sync_protocol write is needed.
    const cfg = w.configText();
    expect(cfg).toContain("# my config");
    expect(cfg).toContain('sync_address = "https://sync.example.com/"');
    expect(cfg).not.toContain("sync_protocol");

    // Session saved, key file created, backup dir exists.
    expect(metaSession(w.paths.metaPath)).toBe("sess-token-1");
    expect(existsSync(w.paths.keyPath)).toBe(true);
    expect(
      existsSync(
        join(w.paths.dataDir, ".pi-completion-atuin-backup", "COMPLETE"),
      ),
    ).toBe(true);

    // Login POST went to the chosen server.
    const loginCall = w.fetchCalls.find((c) => c.url.endsWith("/login"));
    expect(loginCall?.url).toBe("https://sync.example.com/login");
    expect(JSON.parse(loginCall?.body ?? "{}")).toEqual({
      username: "alice",
      password: "pw",
    });
  });

  it("uses the existing key file by default on blank input", async () => {
    writeFileSync(join(dir, "key"), KEY_A.encode());
    const w = makeWorld({});
    w.queues.select.push("legacy");
    w.queues.text.push("bob");
    w.queues.secret.push("pw", "");

    const result = await runLegacyLogin(w.deps, {
      addressArg: "https://sync.example.com",
    });
    expect(result.key).toBe("existing");
    // Key file content unchanged (same key re-encoded identically).
    expect(readFileSync(join(dir, "key"), "utf8").trim()).toBe(
      KEY_A.encode().trim(),
    );
  });

  it("accepts an address argument and skips the server prompt", async () => {
    const w = makeWorld({});
    w.queues.select.push("legacy"); // only the protocol prompt remains
    w.queues.text.push("carol");
    w.queues.secret.push("pw", KEY_A.encode());

    const result = await runLegacyLogin(w.deps, {
      addressArg: "https://sync.example.com",
    });
    expect(result.server).toBe("sync.example.com");
    expect(w.selectCalls).toHaveLength(1);
    expect(w.selectCalls[0]).toContain("protocol");
  });

  it("rejects the official server as Hub-unsupported before any prompt", async () => {
    const w = makeWorld({});
    await expect(
      runLegacyLogin(w.deps, { addressArg: "https://api.atuin.sh" }),
    ).rejects.toMatchObject({ code: "account.hub-unsupported" });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("fails closed when a verified enabled daemon is running", async () => {
    const w = makeWorld({ daemonEnabled: true, daemonState: "running" });
    await expect(runLegacyLogin(w.deps, {})).rejects.toMatchObject({
      code: "account.daemon-active",
    });
    expect(w.fetchCalls).toHaveLength(0);
    expect(w.queues.select).toHaveLength(0); // no prompts consumed
  });

  it("fails closed when verified IPC finds a daemon the heuristic missed", async () => {
    // Heuristic sees a clean slate (enabled, pidfile absent) but IPC
    // verifies a live daemon — key/session mutation must not proceed.
    const { probe, session } = verifiedDaemonProbe();
    const w = makeWorld({
      daemonEnabled: true,
      daemonState: "not-running",
      probeDaemon: probe,
    });
    await expect(runLegacyLogin(w.deps, {})).rejects.toMatchObject({
      code: "account.daemon-active",
      message: expect.stringContaining("verified Atuin daemon"),
    });
    expect(session.close).toHaveBeenCalled();
    expect(w.fetchCalls).toHaveLength(0);
    expect(w.queues.select).toHaveLength(0);
  });

  it("fails closed when IPC is unverifiable even though the heuristic is clean", async () => {
    const w = makeWorld({
      daemonEnabled: true,
      daemonState: "not-running",
      probeDaemon: unreachableDaemonProbe(),
    });
    await expect(runLegacyLogin(w.deps, {})).rejects.toMatchObject({
      code: "account.daemon-active",
      message: expect.stringContaining("atuin daemon stop"),
    });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("proceeds with a notice when IPC verifies the enabled daemon is stopped", async () => {
    const w = makeWorld({
      daemonEnabled: true,
      daemonState: "not-running",
      probeDaemon: notRunningDaemonProbe(),
    });
    w.queues.select.push("custom", "legacy");
    w.queues.text.push("https://sync.example.com", "alice");
    w.queues.secret.push("pw", "");

    const result = await runLegacyLogin(w.deps, {});
    expect(result.protocol).toBe("legacy");
    expect(
      w.notifications.some((n) => n.message.includes("daemon is enabled")),
    ).toBe(true);
  });

  it("refuses to log in when a legacy session already exists", async () => {
    const w = makeWorld({ authState: "legacy" });
    const originalConfig = w.configText();
    w.queues.select.push("legacy");
    await expect(
      runLegacyLogin(w.deps, { addressArg: "https://sync.example.com" }),
    ).rejects.toMatchObject({ code: "account.already-logged-in" });
    expect(w.configText()).toBe(originalConfig);
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("rolls back the session when the scripted env key is wrong", async () => {
    const w = makeWorld({
      env: { ATUIN_ENCRYPTION_KEY: KEY_A.encode() },
    });
    w.queues.select.push("legacy");
    w.queues.text.push("scripted-user");
    w.queues.secret.push("pw"); // password; the key comes from the env
    w.server.recordIndex = { hosts: { [HOST]: { history: 1 } } };
    w.server.recordPage = [encryptedRemoteRecord(KEY_B)];

    await expect(
      runLegacyLogin(w.deps, {
        addressArg: "https://sync.example.com",
      }),
    ).rejects.toMatchObject({ code: "account.wrong-key" });

    // No retry prompt was offered (scripted key), session rolled back.
    expect(w.queues.secret).toHaveLength(0);
    expect(metaSession(w.paths.metaPath)).toBeUndefined();
    expect(existsSync(w.paths.keyPath)).toBe(false);
  });

  it("retries with a prompted key after WrongKey and persists the valid one", async () => {
    const w = makeWorld({});
    w.server.recordIndex = { hosts: { [HOST]: { history: 1 } } };
    w.server.recordPage = [encryptedRemoteRecord(KEY_B)];

    w.queues.select.push("legacy");
    w.queues.text.push("dave");
    // password, wrong key (KEY_A), then correct key (KEY_B)
    w.queues.secret.push("pw", KEY_A.encode(), KEY_B.encode());

    const result = await runLegacyLogin(w.deps, {
      addressArg: "https://sync.example.com",
    });

    expect(result.key).toBe("provided");
    expect(result.keyVerified).toBe("remote");
    expect(metaSession(w.paths.metaPath)).toBe("sess-token-1");
    // KEY_B was persisted.
    const stored = readFileSync(w.paths.keyPath, "utf8");
    expect(AtuinKey.decode(stored).equals(KEY_B)).toBe(true);
  });

  it("keeps the unverified retry candidate when re-verification is unreachable", async () => {
    const KEY_C = AtuinKey.fromBytes(new Uint8Array(32).fill(44));
    const w = makeWorld({});
    w.server.recordIndex = { hosts: { [HOST]: { history: 1 } } };
    w.server.recordPage = [encryptedRemoteRecord(KEY_B)];
    // First verify reads the record (wrong-key for KEY_A); the retry's
    // verify hits a transport failure → unreachable.
    w.server.failRecordNextAfter = 1;

    w.queues.select.push("legacy");
    w.queues.text.push("ivy");
    w.queues.secret.push("pw", KEY_A.encode(), KEY_C.encode());

    const result = await runLegacyLogin(w.deps, {
      addressArg: "https://sync.example.com",
    });

    expect(result.keyVerified).toBe("unreachable");
    expect(metaSession(w.paths.metaPath)).toBe("sess-token-1");
    // The candidate — not the proven-wrong resolved key — is persisted.
    const stored = readFileSync(w.paths.keyPath, "utf8");
    expect(AtuinKey.decode(stored).equals(KEY_C)).toBe(true);
  });

  it("rolls back the session when the user cancels the wrong-key retry", async () => {
    const w = makeWorld({});
    w.server.recordIndex = { hosts: { [HOST]: { history: 1 } } };
    w.server.recordPage = [encryptedRemoteRecord(KEY_B)];

    w.queues.select.push("legacy");
    w.queues.text.push("erin");
    w.queues.secret.push("pw", KEY_A.encode(), undefined); // Esc on retry

    await expect(
      runLegacyLogin(w.deps, { addressArg: "https://sync.example.com" }),
    ).rejects.toMatchObject({ code: "account.wrong-key" });

    expect(metaSession(w.paths.metaPath)).toBeUndefined();
    expect(existsSync(w.paths.keyPath)).toBe(false);
  });

  it("finalizes with a warning when remote verification is unreachable", async () => {
    const w = makeWorld({});
    w.server.recordIndex = "not-an-object"; // malformed → unreachable

    w.queues.select.push("legacy");
    w.queues.text.push("fred");
    w.queues.secret.push("pw", KEY_A.encode());

    const result = await runLegacyLogin(w.deps, {
      addressArg: "https://sync.example.com",
    });

    expect(result.keyVerified).toBe("unreachable");
    expect(metaSession(w.paths.metaPath)).toBe("sess-token-1");
    expect(
      w.notifications.some(
        (n) => n.level === "warning" && n.message.includes("verify"),
      ),
    ).toBe(true);
  });

  it("refuses to overwrite an undecodable key file", async () => {
    writeFileSync(join(dir, "key"), "not-a-key");
    const w = makeWorld({});
    w.queues.select.push("legacy");
    w.queues.text.push("gina");
    w.queues.secret.push("pw", ""); // blank → tries existing key file

    await expect(
      runLegacyLogin(w.deps, { addressArg: "https://sync.example.com" }),
    ).rejects.toMatchObject({ code: "account.keyfile-invalid" });
    expect(w.fetchCalls.filter((c) => c.url.endsWith("/login"))).toHaveLength(
      0,
    );
  });

  it("blocks a different key when residual records cannot be decrypted", async () => {
    // records.db with a row encrypted under KEY_B; login resolves KEY_A.
    const recordsPath = join(dir, "records.db");
    makeSqliteDb(recordsPath, "records", {
      tables: ["records", "store"],
    });
    const db = new DatabaseSync(recordsPath);
    db.exec("DROP TABLE store");
    db.exec(
      `CREATE TABLE store (id TEXT PRIMARY KEY, idx INTEGER NOT NULL,
        host TEXT NOT NULL, tag TEXT NOT NULL, timestamp INTEGER NOT NULL,
        version TEXT NOT NULL, data BLOB, cek BLOB)`,
    );
    const assertion = recordImplicitAssertion({
      id: REC_ID,
      idx: 0,
      version: "v1",
      tag: "history",
      host: HOST,
    });
    const enc = encryptSync(new TextEncoder().encode("x"), KEY_B, assertion);
    const wire = JSON.parse(encryptedDataToJson(enc)) as {
      data: string;
      content_encryption_key: string;
    };
    db.prepare(
      "INSERT INTO store (id, idx, host, tag, timestamp, version, data, cek) VALUES (?,?,?,?,0,?,?,?)",
    ).run(
      REC_ID,
      0,
      HOST,
      "history",
      "v1",
      wire.data,
      wire.content_encryption_key,
    );
    db.close();

    const w = makeWorld({});
    w.queues.select.push("legacy");
    w.queues.text.push("hank");
    w.queues.secret.push("pw", KEY_A.encode());

    await expect(
      runLegacyLogin(w.deps, { addressArg: "https://sync.example.com" }),
    ).rejects.toMatchObject({ code: "account.residual-records" });
    // Failed before the login request — nothing was persisted.
    expect(w.fetchCalls.filter((c) => c.url.endsWith("/login"))).toHaveLength(
      0,
    );
    expect(existsSync(w.paths.keyPath)).toBe(false);
  });

  it("planKeyPersist is a no-op for the already-stored key", () => {
    writeFileSync(join(dir, "key"), KEY_A.encode());
    const w = makeWorld({});
    const plan = planKeyPersist(w.deps, {
      keyPath: join(dir, "key"),
      key: KEY_A,
      recordStorePath: { kind: "file", path: join(dir, "records.db") },
    });
    expect(plan).toEqual({ action: "none" });
  });
});
