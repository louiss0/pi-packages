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
import { openReadOnlySqlite } from "../../test/sqlite-fixtures";
import { baseSnapshot } from "../../test/snapshot-fixture";
import { createNodeMetaDeps, openMetaStore } from "../state/meta";
import { createNodeBackupDeps } from "../state/backup";
import type { AtuinStateSnapshot } from "../state/types";
import type { HttpFetch, HttpResponse } from "./http";
import { runHubLogin } from "./hub-login";
import { runLogin } from "./login-dispatch";
import type { AtuinLoginDeps, LoginPrompts } from "./login";

const GENERATED_KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(33));

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-hub-login-test-"));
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
  syncAddress?: string;
  syncProtocol?: "auto" | "hub" | "legacy" | "unknown";
  protocol?: AtuinStateSnapshot["config"]["protocol"];
  envOverrides?: string[];
  /** What openBrowser returns; calls are recorded in `openedUrls`. */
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
    /** POST /login response (legacy dispatch test only). */
    loginBody: { session: "sess-token-1", auth: "cli" } as unknown,
    cliCodeStatus: 200,
    cliCodeBody: { code: "code-1234-5678-90ab" } as unknown,
    /** Queue of /auth/cli/verify responses; defaults to 401 pending. */
    verifyQueue: [] as ({ status: number; body?: unknown } | "throw")[],
    verifyCalls: 0,
    meStatus: 200,
    /** Queue of Hub /api/v0/login responses; defaults to a hub-token 200. */
    hubLoginQueue: [] as { status: number; body?: unknown }[],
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
    } else if (u.pathname.endsWith("/api/v0/me")) {
      status = server.meStatus;
      body = {};
    } else if (u.pathname.endsWith("/api/v0/login")) {
      const next = server.hubLoginQueue.shift() ?? {
        status: 200,
        body: { session: "atapi_pw", auth: "hub", user_id: "u-1" },
      };
      status = next.status;
      body = next.body ?? {};
    } else if (u.pathname.endsWith("/api/v0/record/next")) {
      body = server.recordPage;
    } else if (u.pathname.endsWith("/api/v0/record")) {
      body = server.recordIndex;
    } else if (u.pathname.endsWith("/login")) {
      body = server.loginBody;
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

describe("runHubLogin — browser flow", () => {
  it("happy path: self-hosted hub sign-in saves hub_session + user id", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push(""); // blank → generate key candidate
    w.queues.select.push("browser");
    w.server.verifyQueue.push({
      status: 200,
      body: { token: "atapi_tok", user_id: "user-1" },
    });

    const result = await runHubLogin(w.deps, HUB_OPTS);

    expect(result.protocol).toBe("hub");
    expect(result.authMethod).toBe("browser");
    expect(result.server).toBe("sync.example.com");
    expect(result.key).toBe("generated");
    expect(result.keyVerified).toBe("remote");
    expect(result.configChanged).toBe(true);

    // config.toml gained an explicit sync_protocol = "hub" (auto would
    // infer legacy for a self-hosted server).
    expect(w.configText()).toContain('sync_protocol = "hub"');

    // Browser opened at the approval URL carrying the full code.
    expect(w.openedUrls).toHaveLength(1);
    expect(w.openedUrls[0]).toBe(
      "https://sync.example.com/auth/cli?code=code-1234-5678-90ab",
    );

    // The CLI-code request reported the injected hostname.
    const codeCall = w.fetchCalls.find((c) => c.url.endsWith("/auth/cli/code"));
    expect(codeCall?.method).toBe("POST");
    expect(JSON.parse(codeCall?.body ?? "{}")).toEqual({
      hostname: "test-host",
    });

    // hub_session + hub_user_id saved; legacy session untouched.
    expect(metaHub(w.paths.metaPath)).toEqual({
      session: "atapi_tok",
      userId: "user-1",
    });
    expect(metaSession(w.paths.metaPath)).toBeUndefined();
    expect(existsSync(w.paths.keyPath)).toBe(true);

    // Remote key verification used the Bearer record endpoints.
    const recordCall = w.fetchCalls.find((c) =>
      c.url.endsWith("/api/v0/record"),
    );
    expect(recordCall).toBeDefined();
  });

  it("displays the URL and short code when no browser is available", async () => {
    const w = makeWorld({ ...SELF_HOSTED, browserOpens: false });
    w.queues.secret.push("");
    w.queues.select.push("browser");
    w.server.verifyQueue.push({
      status: 200,
      body: { token: "atapi_tok" },
    });

    const result = await runHubLogin(w.deps, HUB_OPTS);
    expect(result.authMethod).toBe("browser");

    expect(w.openedUrls).toHaveLength(1); // attempted, returned false
    const warning = w.notifications.find(
      (n) => n.level === "warning" && n.message.includes("browser"),
    );
    expect(warning).toBeDefined();
    expect(warning!.message).toContain(
      "https://sync.example.com/auth/cli?code=code-1234-5678-90ab",
    );
    // Short code = first 8 chars of the full code.
    expect(warning!.message).toContain("code-1234");
    // user_id absent → hub_user_id not stored.
    expect(metaHub(w.paths.metaPath)).toEqual({ session: "atapi_tok" });
  });

  it("polls through pending responses until the Hub completes", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push("");
    w.queues.select.push("browser");
    w.server.verifyQueue.push(
      { status: 401 }, // not yet authorized
      { status: 200, body: {} }, // still pending
      { status: 200, body: { token: "atapi_tok" } },
    );

    const result = await runHubLogin(w.deps, HUB_OPTS);
    expect(result.keyVerified).toBe("remote");
    expect(w.server.verifyCalls).toBe(3);
    expect(metaHub(w.paths.metaPath).session).toBe("atapi_tok");
  });

  it("tolerates transient poll errors as pending", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push("");
    w.queues.select.push("browser");
    w.server.verifyQueue.push("throw", {
      status: 200,
      body: { token: "atapi_tok" },
    });

    const result = await runHubLogin(w.deps, HUB_OPTS);
    expect(result.authMethod).toBe("browser");
    expect(w.server.verifyCalls).toBe(2);
    expect(metaHub(w.paths.metaPath).session).toBe("atapi_tok");
  });

  it("fails with auth-failed when the Hub reports an error", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push("");
    w.queues.select.push("browser");
    w.server.verifyQueue.push({
      status: 200,
      body: { error: "denied by user" },
    });

    await expect(runHubLogin(w.deps, HUB_OPTS)).rejects.toMatchObject({
      code: "account.auth-failed",
      message: expect.stringContaining("denied by user"),
    });
    // Nothing was persisted — no partial auth state.
    expect(metaHub(w.paths.metaPath).session).toBeUndefined();
    expect(existsSync(w.paths.keyPath)).toBe(false);
  });

  it("times out after the auth window with auth-timeout", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push("");
    w.queues.select.push("browser");
    // verifyQueue empty → every poll is 401 pending; fake clock advances
    // 2s per sleep, so a 5s budget expires after a few polls.

    await expect(
      runHubLogin(w.deps, { ...HUB_OPTS, authTimeoutMs: 5_000 }),
    ).rejects.toMatchObject({ code: "account.auth-timeout" });
    expect(w.server.verifyCalls).toBeGreaterThan(0);
    expect(metaHub(w.paths.metaPath).session).toBeUndefined();
    expect(existsSync(w.paths.keyPath)).toBe(false);
  });

  it("cancellation during the poll stores no auth state", async () => {
    const w = makeWorld(SELF_HOSTED);
    const controller = new AbortController();
    w.deps.cancelSignal = controller.signal;
    w.deps.sleep = async () => {
      controller.abort();
    };
    w.queues.secret.push("");
    w.queues.select.push("browser");
    // verifyQueue empty → pending forever until cancelled.

    await expect(runHubLogin(w.deps, HUB_OPTS)).rejects.toMatchObject({
      code: "account.cancelled",
    });
    expect(metaHub(w.paths.metaPath).session).toBeUndefined();
    expect(existsSync(w.paths.keyPath)).toBe(false);
  });
});

describe("runHubLogin — token flow", () => {
  it("prompts for an API token, verifies it, and saves hub_session", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push("", "atapi_good_token"); // key, then token
    w.queues.select.push("token");

    const result = await runHubLogin(w.deps, HUB_OPTS);

    expect(result.authMethod).toBe("token");
    expect(result.keyVerified).toBe("remote");
    // /api/v0/me was called with Bearer auth; no CLI-code endpoints used.
    const meCall = w.fetchCalls.find((c) => c.url.endsWith("/api/v0/me"));
    expect(meCall).toBeDefined();
    expect(
      w.fetchCalls.filter((c) => c.url.includes("/auth/cli/")),
    ).toHaveLength(0);
    expect(metaHub(w.paths.metaPath)).toEqual({ session: "atapi_good_token" });
    // Token value never appears in notifications.
    expect(
      w.notifications.every((n) => !n.message.includes("atapi_good_token")),
    ).toBe(true);
  });

  it("reprompts when the entered token lacks the atapi_ prefix", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push("", "not-a-token", "atapi_real");
    w.queues.select.push("token");

    const result = await runHubLogin(w.deps, HUB_OPTS);
    expect(result.authMethod).toBe("token");
    expect(
      w.notifications.some(
        (n) => n.level === "warning" && n.message.includes("atapi_"),
      ),
    ).toBe(true);
    expect(metaHub(w.paths.metaPath).session).toBe("atapi_real");
  });

  it("uses ATUIN_API_TOKEN without asking for a method or token", async () => {
    const w = makeWorld({
      ...SELF_HOSTED,
      env: { ATUIN_API_TOKEN: "atapi_env_token" },
    });
    w.queues.secret.push(""); // key only

    const result = await runHubLogin(w.deps, HUB_OPTS);
    expect(result.authMethod).toBe("token");
    // Only the key secret prompt ran — no auth-method select, no token secret.
    expect(w.selectCalls).toHaveLength(0);
    expect(w.queues.secret).toHaveLength(0);
    expect(metaHub(w.paths.metaPath).session).toBe("atapi_env_token");
  });

  it("rejects a revoked token with auth-failed and stores nothing", async () => {
    const w = makeWorld({
      ...SELF_HOSTED,
      env: { ATUIN_API_TOKEN: "atapi_revoked" },
    });
    w.queues.secret.push("");
    w.server.meStatus = 401;

    await expect(runHubLogin(w.deps, HUB_OPTS)).rejects.toMatchObject({
      code: "account.auth-failed",
    });
    expect(metaHub(w.paths.metaPath).session).toBeUndefined();
    expect(existsSync(w.paths.keyPath)).toBe(false);
  });

  it("rejects a non-atapi env token before any request", async () => {
    const w = makeWorld({
      ...SELF_HOSTED,
      env: { ATUIN_API_TOKEN: "sess_not_hub" },
    });
    w.queues.secret.push("");

    await expect(runHubLogin(w.deps, HUB_OPTS)).rejects.toMatchObject({
      code: "account.token-invalid",
    });
    expect(
      w.fetchCalls.filter((c) => c.url.includes("/api/v0/me")),
    ).toHaveLength(0);
  });
});

describe("runHubLogin — protocol + auth guards", () => {
  it("rejects a legacy-resolved target before any config write", async () => {
    const w = makeWorld(SELF_HOSTED);
    await expect(
      runHubLogin(w.deps, { ...HUB_OPTS, protocolHint: "legacy" }),
    ).rejects.toMatchObject({ code: "account.protocol-mismatch" });
    expect(w.configText()).not.toContain("sync_protocol");
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("refuses when a hub session already exists", async () => {
    const w = makeWorld({ ...SELF_HOSTED, authState: "hub" });
    const originalConfig = w.configText();
    await expect(runHubLogin(w.deps, HUB_OPTS)).rejects.toMatchObject({
      code: "account.already-logged-in",
    });
    expect(w.configText()).toBe(originalConfig);
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("upgrades a hub-cli session with an info notice", async () => {
    const w = makeWorld({ ...SELF_HOSTED, authState: "hub-cli" });
    // Key prompt first, then the API-token prompt.
    w.queues.secret.push("", "atapi_tok");
    w.queues.select.push("token");

    const result = await runHubLogin(w.deps, HUB_OPTS);
    expect(result.authMethod).toBe("token");
    expect(
      w.notifications.some(
        (n) => n.level === "info" && n.message.includes("CLI session"),
      ),
    ).toBe(true);
    expect(metaHub(w.paths.metaPath).session).toBe("atapi_tok");
  });

  it("fails closed when a verified enabled daemon is running", async () => {
    const w = makeWorld({
      ...SELF_HOSTED,
      daemonEnabled: true,
      daemonState: "running",
    });
    await expect(runHubLogin(w.deps, HUB_OPTS)).rejects.toMatchObject({
      code: "account.daemon-active",
    });
    expect(w.fetchCalls).toHaveLength(0);
  });
});

describe("runHubLogin — official Hub", () => {
  it("defaults to hub for the official server and uses hub.atuin.sh", async () => {
    const w = makeWorld({ configText: "" });
    w.queues.secret.push(""); // key
    w.queues.select.push("browser");
    w.server.verifyQueue.push({
      status: 200,
      body: { token: "atapi_official", user_id: "u" },
    });

    // No protocol hint needed — official origins infer Hub.
    const result = await runHubLogin(w.deps, {
      addressArg: "https://api.atuin.sh",
    });
    expect(result.protocol).toBe("hub");
    expect(result.configChanged).toBe(false); // auto already covers it

    // Auth endpoints went to the hosted Hub, record endpoints to api.atuin.sh.
    const codeCall = w.fetchCalls.find((c) => c.url.endsWith("/auth/cli/code"));
    expect(codeCall?.url.startsWith("https://hub.atuin.sh/")).toBe(true);
    const recordCall = w.fetchCalls.find((c) =>
      c.url.endsWith("/api/v0/record"),
    );
    expect(recordCall?.url.startsWith("https://api.atuin.sh/")).toBe(true);

    // No protocol prompt was needed for the official origin.
    expect(w.selectCalls.every((t) => !t.includes("Sync protocol"))).toBe(true);
    expect(metaHub(w.paths.metaPath).session).toBe("atapi_official");
  });

  it("honors an explicit legacy sync_protocol on the official origin", async () => {
    const w = makeWorld({
      configText: 'sync_protocol = "legacy"\n',
    });
    // runHubLogin must reject before writing — the target is legacy.
    await expect(
      runHubLogin(w.deps, { addressArg: "https://api.atuin.sh" }),
    ).rejects.toMatchObject({ code: "account.protocol-mismatch" });
    expect(w.configText()).toContain('sync_protocol = "legacy"');
  });
});

describe("runLogin dispatch", () => {
  it("routes an official address to the Hub flow", async () => {
    const w = makeWorld({ configText: "" });
    w.queues.secret.push("");
    w.queues.select.push("browser");
    w.server.verifyQueue.push({
      status: 200,
      body: { token: "atapi_tok" },
    });

    const result = await runLogin(w.deps, {
      addressArg: "https://api.atuin.sh",
    });
    expect(result.protocol).toBe("hub");
    expect(metaHub(w.paths.metaPath).session).toBe("atapi_tok");
  });

  it("routes a legacy-hinted self-hosted server to the legacy flow", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.text.push("alice");
    w.queues.secret.push("pw", ""); // password, then blank → generate

    const result = await runLogin(w.deps, {
      addressArg: "https://sync.example.com",
      protocolHint: "legacy",
    });
    expect(result.protocol).toBe("legacy");
    expect(metaSession(w.paths.metaPath)).toBe("sess-token-1");
    expect(metaHub(w.paths.metaPath).session).toBeUndefined();
  });

  it("asks the wizard for a self-hosted protocol when nothing is explicit", async () => {
    const w = makeWorld({
      configText: 'sync_address = "https://other.example.com"\n',
    });
    // Server prompt: keep current; protocol prompt: hub; key; auth method.
    w.queues.select.push("current", "hub", "token");
    w.queues.secret.push("", "atapi_tok");

    const result = await runLogin(w.deps, {});
    expect(result.protocol).toBe("hub");
    expect(result.server).toBe("other.example.com");
    expect(metaHub(w.paths.metaPath).session).toBe("atapi_tok");
  });

  it("leaves config unchanged when an existing hub session rejects a new target", async () => {
    const originalConfig =
      'sync_address = "https://old.example.com"\nsync_protocol = "hub"\n';
    const w = makeWorld({ configText: originalConfig, authState: "hub" });

    await expect(
      runLogin(w.deps, {
        addressArg: "https://new.example.com",
        protocolHint: "hub",
      }),
    ).rejects.toMatchObject({ code: "account.already-logged-in" });

    expect(w.configText()).toBe(originalConfig);
    expect(w.fetchCalls).toHaveLength(0);
  });
});

describe("runHubLogin — password flow", () => {
  it("prompts username/password and saves a hub token to hub_session", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push(""); // key → generate
    w.queues.select.push("password");
    w.queues.text.push("alice");
    w.queues.secret.push("pw1");
    w.server.hubLoginQueue.push({
      status: 200,
      body: { session: "atapi_pw", auth: "hub", user_id: "u-9" },
    });

    const result = await runHubLogin(w.deps, HUB_OPTS);

    expect(result.authMethod).toBe("password");
    expect(result.keyVerified).toBe("remote");

    const loginCall = w.fetchCalls.find((c) => c.url.endsWith("/api/v0/login"));
    expect(loginCall?.method).toBe("POST");
    expect(JSON.parse(loginCall?.body ?? "{}")).toEqual({
      username: "alice",
      password: "pw1",
    });
    expect(metaHub(w.paths.metaPath)).toEqual({
      session: "atapi_pw",
      userId: "u-9",
    });
    expect(metaSession(w.paths.metaPath)).toBeUndefined();
    // Password value never appears in notifications.
    expect(w.notifications.every((n) => !n.message.includes("pw1"))).toBe(true);
  });

  it("stores a cli-kind token in the legacy session slot with not-migrated notes", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push("");
    w.queues.select.push("password");
    w.queues.text.push("alice");
    w.queues.secret.push("pw1");
    w.server.hubLoginQueue.push({
      status: 200,
      body: { session: "cli-sess-1", auth: "cli" },
    });

    const result = await runHubLogin(w.deps, HUB_OPTS);
    expect(result.authMethod).toBe("password");

    // Token went to the legacy `session` slot, not `hub_session`.
    expect(metaSession(w.paths.metaPath)).toBe("cli-sess-1");
    expect(metaHub(w.paths.metaPath).session).toBeUndefined();

    // Upstream account-not-migrated notes were surfaced.
    expect(
      w.notifications.some(
        (n) =>
          n.level === "info" && n.message.includes("not been fully migrated"),
      ),
    ).toBe(true);

    // Remote verification authenticated with `Token`, not `Bearer`
    // (upstream HubViaCli → AuthToken::Token on the record endpoints).
    const recordCall = w.fetchCalls.find((c) =>
      c.url.endsWith("/api/v0/record"),
    );
    expect(recordCall?.headers["authorization"]).toBe("Token cli-sess-1");
  });

  it("re-prompts for a TOTP code when the Hub answers 2fa_required", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push(""); // key
    w.queues.select.push("password");
    w.queues.text.push("alice");
    w.queues.secret.push("pw1", "123456"); // password, then TOTP
    w.server.hubLoginQueue.push(
      {
        status: 403,
        body: { reason: "2fa required", code: "2fa_required" },
      },
      {
        status: 200,
        body: { session: "atapi_2fa", auth: "hub", user_id: "u-2" },
      },
    );

    const result = await runHubLogin(w.deps, HUB_OPTS);
    expect(result.authMethod).toBe("password");

    const loginCalls = w.fetchCalls.filter((c) =>
      c.url.endsWith("/api/v0/login"),
    );
    expect(loginCalls).toHaveLength(2);
    expect(JSON.parse(loginCalls[0]!.body ?? "{}")).toEqual({
      username: "alice",
      password: "pw1",
    });
    expect(JSON.parse(loginCalls[1]!.body ?? "{}")).toEqual({
      username: "alice",
      password: "pw1",
      totp_code: "123456",
    });
    expect(metaHub(w.paths.metaPath).session).toBe("atapi_2fa");
  });

  it("fails with auth-failed on invalid credentials", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push("");
    w.queues.select.push("password");
    w.queues.text.push("alice");
    w.queues.secret.push("wrong-pw");
    w.server.hubLoginQueue.push({ status: 401, body: {} });

    await expect(runHubLogin(w.deps, HUB_OPTS)).rejects.toMatchObject({
      code: "account.auth-failed",
      message: expect.stringContaining("invalid credentials"),
    });
    expect(metaHub(w.paths.metaPath).session).toBeUndefined();
    expect(metaSession(w.paths.metaPath)).toBeUndefined();
    expect(existsSync(w.paths.keyPath)).toBe(false);
  });

  it("cancels cleanly when the user backs out of the TOTP prompt", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push("");
    w.queues.select.push("password");
    w.queues.text.push("alice");
    w.queues.secret.push("pw1", undefined); // password, then Esc on TOTP
    w.server.hubLoginQueue.push({
      status: 403,
      body: { reason: "2fa required", code: "2fa_required" },
    });

    await expect(runHubLogin(w.deps, HUB_OPTS)).rejects.toMatchObject({
      code: "account.cancelled",
    });
    expect(metaHub(w.paths.metaPath).session).toBeUndefined();
    expect(metaSession(w.paths.metaPath)).toBeUndefined();
  });

  it("accepts the password method via options without the select", async () => {
    const w = makeWorld(SELF_HOSTED);
    w.queues.secret.push(""); // key only
    w.queues.text.push("bob");
    w.queues.secret.push("pw");

    const result = await runHubLogin(w.deps, {
      ...HUB_OPTS,
      authMethod: "password",
    });
    expect(result.authMethod).toBe("password");
    expect(w.selectCalls).toHaveLength(0);
    expect(metaHub(w.paths.metaPath).session).toBe("atapi_pw");
  });
});
