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

import { openReadOnlySqlite } from "../../test/sqlite-fixtures";
import { baseSnapshot } from "../../test/snapshot-fixture";
import { verifiedDaemonProbe } from "../../test/fake-daemon";
import { createNodeBackupDeps } from "../state/backup";
import {
  createNodeMetaDeps,
  openMetaStore,
  saveHubSessionToken,
  saveSessionToken,
} from "../state/meta";
import type { AtuinStateSnapshot } from "../state/types";
import type { HttpFetch, HttpResponse } from "./http";
import type { AtuinLoginDeps, LoginPrompts } from "./login";
import { runPasswordChange } from "./password";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-password-test-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// World harness
// ---------------------------------------------------------------------------

interface WorldOptions {
  protocol?: AtuinStateSnapshot["config"]["protocol"];
  syncAddress?: string;
  syncAddressValid?: boolean;
  officialServer?: boolean;
  daemonEnabled?: boolean;
  daemonState?: AtuinStateSnapshot["daemon"]["state"];
  /** Verified-IPC probe for the daemon coexistence guard (issue #68). */
  probeDaemon?: AtuinLoginDeps["probeDaemon"];
  /**
   * Session material seeded into meta.db. `"absent"` leaves meta.db
   * missing entirely; an empty object creates an empty meta.db.
   */
  meta?: "absent" | { session?: string; hubSession?: string };
}

function makeWorld(opts: WorldOptions = {}) {
  const configFile = join(dir, "config.toml");
  const dataDir = dir;
  const metaPath = join(dir, "meta.db");
  const syncAddress = opts.syncAddress ?? "https://sync.example.com";

  writeFileSync(configFile, 'sync_address = "https://sync.example.com"\n');

  if (opts.meta !== "absent") {
    const meta = openMetaStore(metaPath, createNodeMetaDeps());
    try {
      if (opts.meta?.session !== undefined) {
        saveSessionToken(meta, opts.meta.session);
      }
      if (opts.meta?.hubSession !== undefined) {
        saveHubSessionToken(meta, opts.meta.hubSession, undefined);
      }
    } finally {
      meta.close();
    }
  }

  const snapshot = (): AtuinStateSnapshot => {
    const base = baseSnapshot();
    const protocol = opts.protocol ?? "legacy";
    const metaSpec = opts.meta;
    const hasSession =
      metaSpec !== undefined &&
      metaSpec !== "absent" &&
      metaSpec.session !== undefined;
    const hasHubSession =
      metaSpec !== undefined &&
      metaSpec !== "absent" &&
      metaSpec.hubSession !== undefined;
    const authState: AtuinStateSnapshot["auth"]["state"] =
      protocol === "unknown"
        ? "unknown"
        : protocol === "hub"
          ? hasHubSession
            ? "hub"
            : "none"
          : hasSession
            ? "legacy"
            : "none";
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
        recordStorePath: { kind: "file", path: join(dir, "records.db") },
        keyPath: join(dir, "key"),
        metaDbPath: metaPath,
        daemonPidfilePath: join(dir, "atuin-daemon.pid"),
        syncAddress,
        syncAddressValid: opts.syncAddressValid ?? true,
        protocol,
        officialServer: opts.officialServer ?? false,
      },
      auth: {
        ...base.auth,
        state: authState,
        loggedIn: authState !== "none" && authState !== "unknown",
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
  const queues = {
    text: [] as (string | undefined)[],
    secret: [] as (string | undefined)[],
    select: [] as (string | undefined)[],
  };
  const promptCounts = { text: 0, secret: 0, select: 0 };
  const prompts: LoginPrompts = {
    notify: (message, level) => notifications.push({ message, level }),
    text: async () => {
      promptCounts.text += 1;
      return queues.text.shift();
    },
    secret: async () => {
      promptCounts.secret += 1;
      return queues.secret.shift();
    },
    select: async () => {
      promptCounts.select += 1;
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
    /** Queue of PATCH /account/password responses; defaults to 200 {}. */
    passwordQueue: [] as ({ status: number; body?: unknown } | "throw")[],
  };
  const fetchImpl: HttpFetch = async (url, init) => {
    fetchCalls.push({
      url,
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    const u = new URL(url);
    if (!u.pathname.endsWith("/account/password")) {
      throw new Error(`unexpected fetch ${url}`);
    }
    const next = server.passwordQueue.shift() ?? { status: 200 };
    if (next === "throw") throw new Error("password endpoint unreachable");
    const response: HttpResponse = {
      status: next.status,
      headers: { get: () => null },
      json: async () => next.body ?? {},
      text: async () => JSON.stringify(next.body ?? {}),
    };
    return response;
  };

  const metaDeps = createNodeMetaDeps();
  const deps: AtuinLoginDeps = {
    env: {},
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
    },
    makeDir: metaDeps.mkdir,
    openDatabase: metaDeps.openDatabase,
    openSqlite: openReadOnlySqlite,
    fetch: fetchImpl,
    prompts,
    inspectState: snapshot,
    backup: createNodeBackupDeps(),
    ...(opts.probeDaemon !== undefined
      ? { probeDaemon: opts.probeDaemon }
      : {}),
  };

  return {
    deps,
    queues,
    notifications,
    promptCounts,
    fetchCalls,
    server,
    paths: { configFile, metaPath, dataDir },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runPasswordChange — legacy", () => {
  it("prompts for current + repeated new password and PATCHes with Token auth", async () => {
    const w = makeWorld({
      protocol: "legacy",
      meta: { session: "sess-1" },
    });
    w.queues.secret.push("old-pw", "new-pw", "new-pw");

    const result = await runPasswordChange(w.deps);

    expect(result).toEqual({ server: "sync.example.com", protocol: "legacy" });
    expect(w.fetchCalls).toHaveLength(1);
    const call = w.fetchCalls[0]!;
    expect(call.url).toBe("https://sync.example.com/account/password");
    expect(call.method).toBe("PATCH");
    expect(call.headers["authorization"]).toBe("Token sess-1");
    const body = JSON.parse(call.body ?? "{}") as Record<string, unknown>;
    expect(body).toEqual({
      current_password: "old-pw",
      new_password: "new-pw",
    });
    expect(body).not.toHaveProperty("totp_code");
    // Secrets never reach notifications.
    expect(
      w.notifications.every(
        (n) => !n.message.includes("old-pw") && !n.message.includes("new-pw"),
      ),
    ).toBe(true);
  });

  it("surfaces a wrong current password (401) as auth-failed", async () => {
    const w = makeWorld({
      protocol: "legacy",
      meta: { session: "sess-1" },
    });
    w.queues.secret.push("wrong", "new-pw", "new-pw");
    w.server.passwordQueue.push({ status: 401, body: {} });

    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.auth-failed",
      message: expect.stringContaining("current password is incorrect"),
    });
  });

  it("maps 403 to invalid login details", async () => {
    const w = makeWorld({
      protocol: "legacy",
      meta: { session: "sess-1" },
    });
    w.queues.secret.push("old", "new", "new");
    w.server.passwordQueue.push({ status: 403, body: {} });

    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.auth-failed",
      message: expect.stringContaining("invalid login details"),
    });
  });

  it("never prompts for a TOTP code on legacy servers", async () => {
    const w = makeWorld({
      protocol: "legacy",
      meta: { session: "sess-1" },
    });
    w.queues.secret.push("old", "new", "new");

    await runPasswordChange(w.deps);
    // Exactly three secret prompts: current, new, repeat — no TOTP.
    expect(w.promptCounts.secret).toBe(3);
    expect(w.fetchCalls).toHaveLength(1);
  });
});

describe("runPasswordChange — hub", () => {
  it("PATCHes the self-hosted hub endpoint with Bearer auth", async () => {
    const w = makeWorld({
      protocol: "hub",
      officialServer: false,
      meta: { hubSession: "atapi_tok" },
    });
    w.queues.secret.push("old-pw", "new-pw", "new-pw");

    const result = await runPasswordChange(w.deps);

    expect(result).toEqual({ server: "sync.example.com", protocol: "hub" });
    const call = w.fetchCalls[0]!;
    expect(call.url).toBe("https://sync.example.com/api/v0/account/password");
    expect(call.method).toBe("PATCH");
    expect(call.headers["authorization"]).toBe("Bearer atapi_tok");
    expect(JSON.parse(call.body ?? "{}")).toEqual({
      current_password: "old-pw",
      new_password: "new-pw",
    });
  });

  it("uses hub.atuin.sh for official Hub accounts", async () => {
    const w = makeWorld({
      protocol: "hub",
      syncAddress: "https://api.atuin.sh",
      officialServer: true,
      meta: { hubSession: "atapi_official" },
    });
    w.queues.secret.push("old", "new", "new");

    await runPasswordChange(w.deps);

    expect(w.fetchCalls[0]!.url).toBe(
      "https://hub.atuin.sh/api/v0/account/password",
    );
    expect(w.fetchCalls[0]!.headers["authorization"]).toBe(
      "Bearer atapi_official",
    );
  });

  it("loops on 2fa_required: prompts for a TOTP code and retries", async () => {
    const w = makeWorld({
      protocol: "hub",
      meta: { hubSession: "atapi_tok" },
    });
    w.queues.secret.push("old", "new", "new", "123456");
    w.server.passwordQueue.push(
      {
        status: 403,
        body: { reason: "two-factor required", code: "2fa_required" },
      },
      { status: 200, body: {} },
    );

    const result = await runPasswordChange(w.deps);
    expect(result.protocol).toBe("hub");

    expect(w.fetchCalls).toHaveLength(2);
    expect(JSON.parse(w.fetchCalls[0]!.body ?? "{}")).toEqual({
      current_password: "old",
      new_password: "new",
    });
    expect(JSON.parse(w.fetchCalls[1]!.body ?? "{}")).toEqual({
      current_password: "old",
      new_password: "new",
      totp_code: "123456",
    });
    expect(w.promptCounts.secret).toBe(4);
  });

  it("keeps looping when the Hub challenges again", async () => {
    const w = makeWorld({
      protocol: "hub",
      meta: { hubSession: "atapi_tok" },
    });
    w.queues.secret.push("old", "new", "new", "111111", "222222");
    w.server.passwordQueue.push(
      { status: 403, body: { reason: "2fa", code: "2fa_required" } },
      { status: 403, body: { reason: "2fa", code: "2fa_required" } },
      { status: 200, body: {} },
    );

    await runPasswordChange(w.deps);
    expect(w.fetchCalls).toHaveLength(3);
    expect(JSON.parse(w.fetchCalls[2]!.body ?? "{}")).toMatchObject({
      totp_code: "222222",
    });
  });

  it("fails on invalid_2fa_code without re-prompting forever", async () => {
    const w = makeWorld({
      protocol: "hub",
      meta: { hubSession: "atapi_tok" },
    });
    w.queues.secret.push("old", "new", "new", "000000");
    w.server.passwordQueue.push({
      status: 403,
      body: { reason: "bad code", code: "invalid_2fa_code" },
    });

    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.auth-failed",
      message: expect.stringContaining("two-factor"),
    });
    expect(w.fetchCalls).toHaveLength(1);
  });

  it("cancels cleanly when the user backs out of the TOTP prompt", async () => {
    const w = makeWorld({
      protocol: "hub",
      meta: { hubSession: "atapi_tok" },
    });
    w.queues.secret.push("old", "new", "new", undefined);
    w.server.passwordQueue.push({
      status: 403,
      body: { reason: "2fa", code: "2fa_required" },
    });

    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.cancelled",
    });
    expect(w.fetchCalls).toHaveLength(1);
  });

  it("rejects a non-atapi hub session token before any request", async () => {
    const w = makeWorld({
      protocol: "hub",
      meta: { hubSession: "cli-session-token" },
    });
    w.queues.secret.push("old", "new", "new");

    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.auth-failed",
    });
    expect(w.fetchCalls).toHaveLength(0);
  });
});

describe("runPasswordChange — guards", () => {
  it("fails closed when not logged in (no meta.db)", async () => {
    const w = makeWorld({ protocol: "legacy", meta: "absent" });
    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.not-logged-in",
    });
    expect(w.promptCounts.secret).toBe(0);
    expect(w.fetchCalls).toHaveLength(0);
    // meta.db must not be created by a read-only flow.
    expect(existsSync(w.paths.metaPath)).toBe(false);
  });

  it("fails closed when meta.db has no session keys", async () => {
    const w = makeWorld({ protocol: "legacy", meta: {} });
    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.not-logged-in",
    });
    expect(w.promptCounts.secret).toBe(0);
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("requires the protocol-appropriate session slot (hub-cli cannot change password)", async () => {
    // Hub protocol with only a legacy `session` token: upstream's
    // HubAuthClient has no hub token and reports not-logged-in.
    const w = makeWorld({
      protocol: "hub",
      meta: { session: "cli-sess" },
    });
    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.not-logged-in",
    });
    expect(w.promptCounts.secret).toBe(0);
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("requires the legacy session slot under the legacy protocol", async () => {
    const w = makeWorld({
      protocol: "legacy",
      meta: { hubSession: "atapi_tok" },
    });
    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.not-logged-in",
    });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("rejects an unknown effective protocol", async () => {
    const w = makeWorld({
      protocol: "unknown",
      meta: { session: "sess-1" },
    });
    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.config",
    });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("rejects an invalid configured sync address", async () => {
    const w = makeWorld({
      protocol: "legacy",
      syncAddress: "not a url",
      syncAddressValid: false,
      meta: { session: "sess-1" },
    });
    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.config",
    });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("fails closed when a verified enabled daemon is running", async () => {
    const w = makeWorld({
      protocol: "legacy",
      daemonEnabled: true,
      daemonState: "running",
      meta: { session: "sess-1" },
    });
    w.queues.secret.push("old", "new", "new");
    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.daemon-active",
    });
    expect(w.promptCounts.secret).toBe(0);
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("fails closed when the daemon state cannot be verified", async () => {
    const w = makeWorld({
      protocol: "legacy",
      daemonEnabled: true,
      daemonState: "unknown",
      meta: { session: "sess-1" },
    });
    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.daemon-active",
    });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("fails closed when verified IPC finds a daemon the heuristic missed", async () => {
    const { probe, session } = verifiedDaemonProbe();
    const w = makeWorld({
      protocol: "legacy",
      daemonEnabled: true,
      daemonState: "not-running",
      probeDaemon: probe,
      meta: { session: "sess-1" },
    });
    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.daemon-active",
    });
    expect(session.close).toHaveBeenCalled();
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("warns but proceeds when the daemon is enabled yet not running", async () => {
    const w = makeWorld({
      protocol: "legacy",
      daemonEnabled: true,
      daemonState: "not-running",
      meta: { session: "sess-1" },
    });
    w.queues.secret.push("old", "new", "new");

    const result = await runPasswordChange(w.deps);
    expect(result.protocol).toBe("legacy");
    expect(
      w.notifications.some(
        (n) => n.level === "info" && n.message.includes("daemon"),
      ),
    ).toBe(true);
    expect(w.fetchCalls).toHaveLength(1);
  });
});

describe("runPasswordChange — prompt validation", () => {
  it("requires a non-empty current password", async () => {
    const w = makeWorld({
      protocol: "legacy",
      meta: { session: "sess-1" },
    });
    w.queues.secret.push("", "new", "new");

    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.password-required",
    });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("rejects mismatched new passwords before any request", async () => {
    const w = makeWorld({
      protocol: "legacy",
      meta: { session: "sess-1" },
    });
    w.queues.secret.push("old", "new-a", "new-b");

    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.password-mismatch",
    });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("requires a non-empty new password", async () => {
    const w = makeWorld({
      protocol: "legacy",
      meta: { session: "sess-1" },
    });
    w.queues.secret.push("old", "", "");

    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.password-required",
    });
    expect(w.fetchCalls).toHaveLength(0);
  });

  it("cancels when the user escapes the current-password prompt", async () => {
    const w = makeWorld({
      protocol: "legacy",
      meta: { session: "sess-1" },
    });
    w.queues.secret.push(undefined);

    await expect(runPasswordChange(w.deps)).rejects.toMatchObject({
      code: "account.cancelled",
    });
    expect(w.fetchCalls).toHaveLength(0);
  });
});
