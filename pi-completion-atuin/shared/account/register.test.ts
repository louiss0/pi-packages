import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AtuinKey } from "../crypto/key";
import {
  encryptSync,
  encryptedDataToJson,
  recordImplicitAssertion,
} from "../crypto/envelope";
import { openReadOnlySqlite } from "../../test/sqlite-fixtures";
import { baseSnapshot } from "../../test/snapshot-fixture";
import { createNodeMetaDeps, openMetaStore } from "../state/meta";
import type { AtuinStateSnapshot } from "../state/types";
import { createNodeBackupDeps } from "../state/backup";
import type { HttpFetch, HttpResponse } from "./http";
import type { AtuinLoginDeps, LoginPrompts } from "./login";
import { runLegacyRegister } from "./register";

const KEY_A = AtuinKey.fromBytes(new Uint8Array(32).fill(11));
const KEY_B = AtuinKey.fromBytes(new Uint8Array(32).fill(22));
const GENERATED_KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(33));

const HOST = "123e4567-e89b-42d3-a456-426614174000";
const REC_ID = "223e4567-e89b-42d3-a456-426614174001";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-register-test-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// World harness (mirrors login.test.ts, extended for /user + /register)
// ---------------------------------------------------------------------------

interface WorldOptions {
  configText?: string;
  env?: Record<string, string | undefined>;
  authState?: AtuinStateSnapshot["auth"]["state"];
  daemonEnabled?: boolean;
  daemonState?: AtuinStateSnapshot["daemon"]["state"];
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
    registerStatus: 200,
    registerBody: { session: "reg-session-1", auth: "cli" } as unknown,
    /** When set, GET /user/{name} returns this status (2xx = taken). */
    userStatus: 404,
    loginBody: { session: "sess-token-1", auth: "cli" } as unknown,
    recordIndex: { hosts: {} } as unknown,
    recordPage: [] as unknown[],
    recordNextCalls: 0,
  };
  const fetchImpl: HttpFetch = async (url, init) => {
    fetchCalls.push({
      url,
      method: init.method,
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    const u = new URL(url);
    let body: unknown;
    let status = 200;
    if (u.pathname.endsWith("/register")) {
      body = server.registerBody;
      status = server.registerStatus;
    } else if (/\/user\/[^/]+$/.test(u.pathname)) {
      status = server.userStatus;
      body = status >= 200 && status < 300 ? { username: "x" } : {};
    } else if (u.pathname.endsWith("/login")) {
      body = server.loginBody;
    } else if (u.pathname.endsWith("/api/v0/record/next")) {
      server.recordNextCalls += 1;
      body = server.recordPage;
    } else if (u.pathname.endsWith("/api/v0/record")) {
      body = server.recordIndex;
    } else {
      throw new Error(`unexpected fetch ${url}`);
    }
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

describe("runLegacyRegister", () => {
  it("happy path: registers, enters the key flow, and stores a verified key", async () => {
    const w = makeWorld({
      configText: '# my config\nsync_address = "https://old.example.com"\n',
    });
    w.queues.select.push("custom", "legacy");
    w.queues.text.push(
      "https://sync.example.com",
      "alice",
      "alice@example.com",
    );
    // password, confirmation, then blank key → generate
    w.queues.secret.push("pw1", "pw1", "");

    const result = await runLegacyRegister(w.deps, {});

    expect(result.protocol).toBe("legacy");
    expect(result.server).toBe("sync.example.com");
    expect(result.key).toBe("generated");
    expect(result.keyVerified).toBe("remote");
    expect(result.configChanged).toBe(true);

    // Username probe + register POST + verification calls all hit the server.
    const urls = w.fetchCalls.map((c) => `${c.method} ${c.url}`);
    expect(urls).toContain("GET https://sync.example.com/user/alice");
    expect(urls).toContain("POST https://sync.example.com/register");
    const registerCall = w.fetchCalls.find((c) => c.url.endsWith("/register"));
    expect(JSON.parse(registerCall?.body ?? "{}")).toEqual({
      email: "alice@example.com",
      username: "alice",
      password: "pw1",
    });

    // Session saved, key file created, backup exists.
    expect(metaSession(w.paths.metaPath)).toBe("reg-session-1");
    expect(existsSync(w.paths.keyPath)).toBe(true);
    expect(
      existsSync(
        join(w.paths.dataDir, ".pi-completion-atuin-backup", "COMPLETE"),
      ),
    ).toBe(true);

    // Config rewritten like login does.
    const cfg = w.configText();
    expect(cfg).toContain("# my config");
    expect(cfg).toContain('sync_address = "https://sync.example.com/"');
    expect(cfg).toContain('sync_protocol = "legacy"');
  });

  it("uses the address argument and skips the server prompt", async () => {
    const w = makeWorld({});
    w.queues.select.push("legacy"); // protocol prompt only
    w.queues.text.push("bob", "bob@example.com");
    w.queues.secret.push("pw", "pw", KEY_A.encode());

    const result = await runLegacyRegister(w.deps, {
      addressArg: "https://sync.example.com",
    });

    expect(result.server).toBe("sync.example.com");
    expect(result.key).toBe("provided");
    expect(w.selectCalls).toHaveLength(1);
    expect(w.selectCalls[0]).toContain("protocol");
    expect(metaSession(w.paths.metaPath)).toBe("reg-session-1");
  });

  it("fails with username-taken when the probe succeeds", async () => {
    const w = makeWorld({});
    w.server.userStatus = 200;
    w.queues.select.push("legacy");
    w.queues.text.push("alice", "a@b.c");
    // password x2, then the key prompt (resolved before the register POST).
    w.queues.secret.push("pw", "pw", KEY_A.encode());

    await expect(
      runLegacyRegister(w.deps, { addressArg: "https://sync.example.com" }),
    ).rejects.toMatchObject({ code: "account.username-taken" });

    // The availability probe ran but the register POST never did.
    const urls = w.fetchCalls.map((c) => `${c.method} ${c.url}`);
    expect(urls).toContain("GET https://sync.example.com/user/alice");
    expect(urls.some((u) => u.includes("/register"))).toBe(false);
    expect(metaSession(w.paths.metaPath)).toBeUndefined();
    expect(existsSync(w.paths.keyPath)).toBe(false);
  });

  it("rejects mismatched password confirmation before any network call", async () => {
    const w = makeWorld({});
    w.queues.select.push("legacy");
    w.queues.text.push("carol", "c@d.e");
    w.queues.secret.push("pw1", "pw2");

    await expect(
      runLegacyRegister(w.deps, { addressArg: "https://sync.example.com" }),
    ).rejects.toMatchObject({ code: "account.password-mismatch" });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("rejects an empty password", async () => {
    const w = makeWorld({});
    w.queues.select.push("legacy");
    w.queues.text.push("dan", "d@e.f");
    w.queues.secret.push("", "");

    await expect(
      runLegacyRegister(w.deps, { addressArg: "https://sync.example.com" }),
    ).rejects.toMatchObject({ code: "account.password-required" });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("refuses to register when a session already exists", async () => {
    const w = makeWorld({ authState: "legacy" });
    const originalConfig = w.configText();
    w.queues.select.push("legacy");
    await expect(
      runLegacyRegister(w.deps, { addressArg: "https://sync.example.com" }),
    ).rejects.toMatchObject({ code: "account.already-logged-in" });
    expect(w.configText()).toBe(originalConfig);
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("fails closed when a verified enabled daemon is running", async () => {
    const w = makeWorld({ daemonEnabled: true, daemonState: "running" });
    await expect(runLegacyRegister(w.deps, {})).rejects.toMatchObject({
      code: "account.daemon-active",
    });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("retries a wrong key through the same verification flow as login", async () => {
    const w = makeWorld({});
    w.server.recordIndex = { hosts: { [HOST]: { history: 1 } } };
    w.server.recordPage = [encryptedRemoteRecord(KEY_B)];

    w.queues.select.push("legacy");
    w.queues.text.push("erin", "e@f.g");
    // password x2, wrong key, then correct key
    w.queues.secret.push("pw", "pw", KEY_A.encode(), KEY_B.encode());

    const result = await runLegacyRegister(w.deps, {
      addressArg: "https://sync.example.com",
    });

    expect(result.key).toBe("provided");
    expect(result.keyVerified).toBe("remote");
    expect(metaSession(w.paths.metaPath)).toBe("reg-session-1");
    const stored = readFileSync(w.paths.keyPath, "utf8");
    expect(AtuinKey.decode(stored).equals(KEY_B)).toBe(true);
  });

  it("rolls back the session when the scripted env key is wrong", async () => {
    const w = makeWorld({
      env: { ATUIN_ENCRYPTION_KEY: KEY_A.encode() },
    });
    w.server.recordIndex = { hosts: { [HOST]: { history: 1 } } };
    w.server.recordPage = [encryptedRemoteRecord(KEY_B)];

    w.queues.select.push("legacy");
    w.queues.text.push("fred", "f@g.h");
    w.queues.secret.push("pw", "pw"); // password x2; key comes from env

    await expect(
      runLegacyRegister(w.deps, { addressArg: "https://sync.example.com" }),
    ).rejects.toMatchObject({ code: "account.wrong-key" });

    expect(metaSession(w.paths.metaPath)).toBeUndefined();
    expect(existsSync(w.paths.keyPath)).toBe(false);
  });

  it("cancels cleanly when the user backs out of a credential prompt", async () => {
    const w = makeWorld({});
    w.queues.select.push("legacy");
    w.queues.text.push("gina", undefined); // Esc on email

    await expect(
      runLegacyRegister(w.deps, { addressArg: "https://sync.example.com" }),
    ).rejects.toMatchObject({ code: "account.cancelled" });
    expect(w.fetchCalls).toHaveLength(0);
  });
});
