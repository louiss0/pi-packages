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
import { createNodeBackupDeps } from "../state/backup";
import type { AtuinStateSnapshot } from "../state/types";
import type { HttpFetch, HttpResponse } from "./http";
import type { AtuinLoginDeps, LoginPrompts } from "./login";
import { runRegister } from "./register-dispatch";

const GENERATED_KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(33));
const KEY_B = AtuinKey.fromBytes(new Uint8Array(32).fill(22));

const HOST = "123e4567-e89b-42d3-a456-426614174000";
const REC_ID = "223e4567-e89b-42d3-a456-426614174001";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-hub-register-test-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// World harness (mirrors hub-login.test.ts, extended for register endpoints)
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
  browserOpens?: boolean;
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
  const fetchCalls: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: string;
  }[] = [];
  const server = {
    cliCodeStatus: 200,
    cliCodeBody: { code: "code-1234-5678-90ab" } as unknown,
    verifyQueue: [] as ({ status: number; body?: unknown } | "throw")[],
    verifyCalls: 0,
    /** Queue of Hub /api/v0/register responses. */
    hubRegisterQueue: [] as { status: number; body?: unknown }[],
    /** Legacy register probe/register responses. */
    registerStatus: 200,
    registerBody: { session: "reg-session-1", auth: "cli" } as unknown,
    userStatus: 404,
    recordIndex: { hosts: {} } as unknown,
    recordPage: [] as unknown[],
  };
  const fetchImpl: HttpFetch = async (url, init) => {
    fetchCalls.push({
      url,
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    const u = new URL(url);
    let status = 200;
    let body: unknown;
    if (u.pathname.endsWith("/auth/cli/code")) {
      status = server.cliCodeStatus;
      body = server.cliCodeBody;
    } else if (u.pathname.endsWith("/auth/cli/verify")) {
      server.verifyCalls += 1;
      const next = server.verifyQueue.shift() ?? { status: 401 };
      if (next === "throw") throw new Error("verify unreachable");
      status = next.status;
      body = next.body ?? {};
    } else if (u.pathname.endsWith("/api/v0/register")) {
      const next = server.hubRegisterQueue.shift() ?? {
        status: 200,
        body: { session: "atapi_reg", auth: "hub", user_id: "u-1" },
      };
      status = next.status;
      body = next.body ?? {};
    } else if (u.pathname.endsWith("/api/v0/record/next")) {
      body = server.recordPage;
    } else if (u.pathname.endsWith("/api/v0/record")) {
      body = server.recordIndex;
    } else if (/\/user\/[^/]+$/.test(u.pathname)) {
      status = server.userStatus;
      body = status >= 200 && status < 300 ? { username: "x" } : {};
    } else if (u.pathname.endsWith("/register")) {
      body = server.registerBody;
      status = server.registerStatus;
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

  // -- clock / browser -----------------------------------------------
  let nowValue = 0;
  const openedUrls: string[] = [];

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
    openBrowser: (url) => {
      openedUrls.push(url);
      return opts.browserOpens ?? true;
    },
    hostname: () => "test-host",
    now: () => nowValue,
    sleep: async (ms) => {
      nowValue += ms;
    },
  };

  return {
    deps,
    queues,
    prompts,
    notifications,
    selectCalls,
    fetchCalls,
    openedUrls,
    server,
    paths: { configFile, keyPath, metaPath, recordsPath, dataDir },
    configText: () => configText,
    advanceClock: (ms: number) => {
      nowValue += ms;
    },
  };
}

function metaHub(path: string): { session?: string; userId?: string } {
  const db = openMetaStore(path, createNodeMetaDeps());
  try {
    const session = db.get("hub_session");
    const userId = db.get("hub_user_id");
    return {
      ...(session !== undefined ? { session } : {}),
      ...(userId !== undefined ? { userId } : {}),
    };
  } finally {
    db.close();
  }
}

function metaSession(path: string): string | undefined {
  const db = openMetaStore(path, createNodeMetaDeps());
  try {
    return db.get("session");
  } finally {
    db.close();
  }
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

const SELF_HOSTED = {
  configText: 'sync_address = "https://sync.example.com"\n',
};
const HUB_OPTS = {
  addressArg: "https://sync.example.com",
  protocolHint: "hub" as const,
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runRegister — hub browser signup", () => {
  it("opens the signup URL, saves hub_session, and verifies the key", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push(""); // key → generate
    w.queues.select.push("browser"); // register method
    w.server.verifyQueue.push({
      status: 200,
      body: { token: "atapi_reg", user_id: "u-2" },
    });

    const result = await runRegister(w.deps, HUB_OPTS);

    expect(result.protocol).toBe("hub");
    if (result.protocol === "hub") {
      expect(result.registerMethod).toBe("browser");
    }
    expect(result.key).toBe("generated");
    expect(result.keyVerified).toBe("remote");
    expect(result.configChanged).toBe(true);
    expect(w.configText()).toContain('sync_protocol = "hub"');

    // The approval URL carries the CLI code AND the upstream signup flag.
    expect(w.openedUrls).toHaveLength(1);
    const opened = new URL(w.openedUrls[0]!);
    expect(opened.origin).toBe("https://sync.example.com");
    expect(opened.pathname).toBe("/auth/cli");
    expect(opened.searchParams.get("code")).toBe("code-1234-5678-90ab");
    expect(opened.searchParams.get("signup")).toBe("1");

    // hub_session + hub_user_id saved; legacy session untouched.
    expect(metaHub(w.paths.metaPath)).toEqual({
      session: "atapi_reg",
      userId: "u-2",
    });
    expect(metaSession(w.paths.metaPath)).toBeUndefined();
    expect(existsSync(w.paths.keyPath)).toBe(true);
  });

  it("displays the signup URL when no browser is available", async () => {
    const w = makeWorld({ ...SELF_HOSTED, browserOpens: false });
    w.queues.secret.push("");
    w.queues.select.push("browser");
    w.server.verifyQueue.push({
      status: 200,
      body: { token: "atapi_reg" },
    });

    const result = await runRegister(w.deps, HUB_OPTS);
    expect(result.protocol).toBe("hub");

    const warning = w.notifications.find(
      (n) => n.level === "warning" && n.message.includes("browser"),
    );
    expect(warning).toBeDefined();
    expect(warning!.message).toContain("signup=1");
    expect(metaHub(w.paths.metaPath).session).toBe("atapi_reg");
  });
});

describe("runRegister — hub direct API registration", () => {
  it("collects username/email/password and saves hub_session", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push(""); // key → generate
    w.queues.select.push("api"); // register method
    w.queues.text.push("bob", "bob@example.com");
    w.queues.secret.push("pw1", "pw1"); // password + confirmation
    w.server.hubRegisterQueue.push({
      status: 200,
      body: { session: "atapi_reg2", auth: "hub", user_id: "u-3" },
    });

    const result = await runRegister(w.deps, HUB_OPTS);

    expect(result.protocol).toBe("hub");
    if (result.protocol === "hub") {
      expect(result.registerMethod).toBe("api");
    }

    const registerCall = w.fetchCalls.find((c) =>
      c.url.endsWith("/api/v0/register"),
    );
    expect(registerCall?.method).toBe("POST");
    expect(JSON.parse(registerCall?.body ?? "{}")).toEqual({
      email: "bob@example.com",
      username: "bob",
      password: "pw1",
    });
    // No browser/CLI-code endpoints were used.
    expect(
      w.fetchCalls.filter((c) => c.url.includes("/auth/cli/")),
    ).toHaveLength(0);

    expect(metaHub(w.paths.metaPath)).toEqual({
      session: "atapi_reg2",
      userId: "u-3",
    });
    expect(metaSession(w.paths.metaPath)).toBeUndefined();
  });

  it("stores a cli-kind register token in the legacy session slot", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push("");
    w.queues.select.push("api");
    w.queues.text.push("carol", "carol@example.com");
    w.queues.secret.push("pw", "pw");
    w.server.hubRegisterQueue.push({
      status: 200,
      body: { session: "cli-reg-1", auth: "cli" },
    });

    const result = await runRegister(w.deps, HUB_OPTS);
    expect(result.protocol).toBe("hub");

    expect(metaSession(w.paths.metaPath)).toBe("cli-reg-1");
    expect(metaHub(w.paths.metaPath).session).toBeUndefined();
    expect(
      w.notifications.some(
        (n) =>
          n.level === "info" && n.message.includes("not been fully migrated"),
      ),
    ).toBe(true);

    // Remote verification used `Token` auth (HubViaCli semantics).
    const recordCall = w.fetchCalls.find((c) =>
      c.url.endsWith("/api/v0/record"),
    );
    expect(recordCall?.headers["authorization"]).toBe("Token cli-reg-1");
  });

  it("rejects a password mismatch before any network call", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push(""); // key
    w.queues.select.push("api");
    w.queues.text.push("dan", "dan@example.com");
    w.queues.secret.push("pw1", "pw2");

    await expect(runRegister(w.deps, HUB_OPTS)).rejects.toMatchObject({
      code: "account.password-mismatch",
    });
    expect(w.fetchCalls).toHaveLength(0);
    expect(metaHub(w.paths.metaPath).session).toBeUndefined();
  });

  it("rejects an empty password", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push("");
    w.queues.select.push("api");
    w.queues.text.push("erin", "erin@example.com");
    w.queues.secret.push("", "");

    await expect(runRegister(w.deps, HUB_OPTS)).rejects.toMatchObject({
      code: "account.password-required",
    });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("surfaces the Hub rejection reason", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push("");
    w.queues.select.push("api");
    w.queues.text.push("fred", "fred@example.com");
    w.queues.secret.push("pw", "pw");
    w.server.hubRegisterQueue.push({
      status: 400,
      body: { reason: "username already taken" },
    });

    await expect(runRegister(w.deps, HUB_OPTS)).rejects.toMatchObject({
      code: "account.register-failed",
      message: "username already taken",
    });
    expect(metaHub(w.paths.metaPath).session).toBeUndefined();
    expect(existsSync(w.paths.keyPath)).toBe(false);
  });

  it("retries a wrong key through the same verification flow as login", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.server.recordIndex = { hosts: { [HOST]: { history: 1 } } };
    w.server.recordPage = [encryptedRemoteRecord(KEY_B)];

    w.queues.secret.push(""); // key → generate candidate
    w.queues.select.push("api");
    w.queues.text.push("gina", "gina@example.com");
    w.queues.secret.push("pw", "pw");
    // Wrong-key retry prompt happens inside finalizeLoginSession.
    w.queues.secret.push(KEY_B.encode());

    const result = await runRegister(w.deps, HUB_OPTS);
    expect(result.protocol).toBe("hub");
    expect(result.key).toBe("provided");
    expect(result.keyVerified).toBe("remote");

    const stored = readFileSync(w.paths.keyPath, "utf8");
    expect(AtuinKey.decode(stored).equals(KEY_B)).toBe(true);
    expect(metaHub(w.paths.metaPath).session).toBe("atapi_reg");
  });
});

describe("runRegister — dispatch + guards", () => {
  it("routes a legacy-hinted self-hosted server to the legacy flow", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.text.push("alice", "alice@example.com");
    w.queues.secret.push("pw", "pw", ""); // password, confirm, key → generate

    const result = await runRegister(w.deps, {
      addressArg: "https://sync.example.com",
      protocolHint: "legacy",
    });

    expect(result.protocol).toBe("legacy");
    // Legacy register hits /user + /register plus record-index key
    // verification (/api/v0/record is shared by both protocols); it never
    // touches the Hub auth endpoints.
    const urls = w.fetchCalls.map((c) => `${c.method} ${c.url}`);
    expect(urls).toContain("GET https://sync.example.com/user/alice");
    expect(urls).toContain("POST https://sync.example.com/register");
    const hubAuthCalls = w.fetchCalls.filter(
      (c) =>
        c.url.includes("/auth/cli/") ||
        c.url.includes("/api/v0/register") ||
        c.url.includes("/api/v0/login") ||
        c.url.includes("/api/v0/me"),
    );
    expect(hubAuthCalls).toHaveLength(0);
    expect(metaSession(w.paths.metaPath)).toBe("reg-session-1");
    expect(metaHub(w.paths.metaPath).session).toBeUndefined();
  });

  it("refuses when a hub session already exists", async () => {
    const w = makeWorld({ ...SELF_HOSTED, authState: "hub" });
    await expect(runRegister(w.deps, HUB_OPTS)).rejects.toMatchObject({
      code: "account.already-logged-in",
    });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("refuses when a hub-via-cli session already exists", async () => {
    const w = makeWorld({ ...SELF_HOSTED, authState: "hub-cli" });
    await expect(runRegister(w.deps, HUB_OPTS)).rejects.toMatchObject({
      code: "account.already-logged-in",
    });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("leaves config unchanged when an existing session rejects a new target", async () => {
    const originalConfig =
      'sync_address = "https://old.example.com"\nsync_protocol = "hub"\n';
    const w = makeWorld({ configText: originalConfig, authState: "hub" });

    await expect(
      runRegister(w.deps, {
        addressArg: "https://new.example.com",
        protocolHint: "hub",
      }),
    ).rejects.toMatchObject({ code: "account.already-logged-in" });

    expect(w.configText()).toBe(originalConfig);
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("fails closed when a verified enabled daemon is running", async () => {
    const w = makeWorld({
      ...SELF_HOSTED,
      daemonEnabled: true,
      daemonState: "running",
    });
    await expect(runRegister(w.deps, HUB_OPTS)).rejects.toMatchObject({
      code: "account.daemon-active",
    });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("asks the protocol wizard for a self-hosted server with no hint", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push(""); // key
    // protocol select (self-hosted), then register method select.
    w.queues.select.push("hub", "api");
    w.queues.text.push("hank", "hank@example.com");
    w.queues.secret.push("pw", "pw");
    w.server.hubRegisterQueue.push({
      status: 200,
      body: { session: "atapi_wiz", auth: "hub" },
    });

    const result = await runRegister(w.deps, {
      addressArg: "https://sync.example.com",
    });
    expect(result.protocol).toBe("hub");
    expect(metaHub(w.paths.metaPath).session).toBe("atapi_wiz");
  });
});
