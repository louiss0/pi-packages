/**
 * Real-CLI interoperability tests — issue #70, the release gate for spec
 * #46. These tests run the package against the REAL Atuin 18.30.x binaries
 * from https://github.com/atuinsh/atuin/releases/tag/v18.30.0:
 *
 * - `ATUIN_BIN`        — the `atuin` client CLI (gates every suite here)
 * - `ATUIN_SERVER_BIN` — `atuin-server` (gates only the sync suite)
 *
 * When the variables are unset every suite is skipped, so `nx test` stays
 * hermetic. Point them at binaries kept OUTSIDE the repo; every test works
 * inside per-suite temp dirs pointed at by `ATUIN_HOME` — the developer's
 * real Atuin state is never touched.
 *
 * Covered directions:
 *
 * - real CLI creates/migrates state -> package inspects it as the pinned
 *   18.30.x schema and reads its history rows;
 * - package creates the stores -> the real CLI adopts them and writes
 *   into them without migration or corruption;
 * - package records history (record-first `records.db` + plaintext
 *   `history.db`) -> the real CLI lists, verifies, and re-syncs it;
 * - package sync client <-> real `atuin-server` <-> real CLI on a second
 *   install, in both directions;
 * - first-mutation backup on real-CLI-created state;
 * - unknown/newer schema: both sides refuse writes visibly;
 * - daemon IPC: build-verified session + StartHistory/EndHistory against a
 *   real `atuin daemon`.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createNodeDaemonIpcDeps,
  probeDaemonIpc,
} from "../shared/daemon/service";
import {
  createHistoryRecorder,
  createNodeHistoryRecorderDeps,
} from "../shared/history/recorder";
import { openAtuinHistoryStore } from "../shared/history/store";
import {
  createNodeHistoryWriterDeps,
  HistoryWriterError,
  openHistoryWriteStore,
} from "../shared/history/writer";
import {
  createNodeRecordsStoreDeps,
  openRecordsStore,
  RecordsStoreError,
} from "../shared/records/store";
import { createNodeDeps, inspectAtuinState } from "../shared/state/inspect";
import {
  createNodeMetaDeps,
  MetaStoreError,
  openMetaStore,
} from "../shared/state/meta";
import { BACKUP_DIR_NAME } from "../shared/state/backup";
import {
  createSyncService,
  createNodeSyncServiceDeps,
} from "../shared/sync/service";

const ATUIN_BIN = process.env["ATUIN_BIN"]?.trim() || undefined;
const ATUIN_SERVER_BIN = process.env["ATUIN_SERVER_BIN"]?.trim() || undefined;
const HAS_CLI = ATUIN_BIN !== undefined;
const HAS_SERVER = HAS_CLI && ATUIN_SERVER_BIN !== undefined;

const describeCli = HAS_CLI ? describe : describe.skip;
const describeServer = HAS_SERVER ? describe : describe.skip;

/** Session id the CLI requires in env for `history list` (`ATUIN_SESSION`). */
const CLI_SESSION = "018f0000-0000-7000-8000-000000000001";

// ---------------------------------------------------------------------------
// Scratch dirs + env
// ---------------------------------------------------------------------------

const scratchDirs: string[] = [];

function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** process.env minus every ATUIN_* variable (hermetic child env). */
function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.toUpperCase().startsWith("ATUIN_")) continue;
    env[key] = value;
  }
  return env;
}

function cliEnv(
  home: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    ...baseEnv(),
    ATUIN_HOME: home,
    ATUIN_SESSION: CLI_SESSION,
    ...extra,
  };
}

function pkgEnv(
  home: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return { ...baseEnv(), ATUIN_HOME: home, ...extra };
}

// ---------------------------------------------------------------------------
// Real CLI runner
// ---------------------------------------------------------------------------

interface CliRun {
  status: number;
  stdout: string;
  stderr: string;
}

function cli(
  args: readonly string[],
  opts: { home: string; cwd?: string; env?: Record<string, string> },
): CliRun {
  // spawnSync fails outright when cwd does not exist — the home dir is the
  // default cwd, so make sure it is there before the child launches.
  mkdirSync(opts.home, { recursive: true });
  const result = spawnSync(ATUIN_BIN as string, [...args], {
    env: cliEnv(opts.home, opts.env),
    cwd: opts.cwd ?? opts.home,
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function cliOk(
  args: readonly string[],
  opts: { home: string; cwd?: string; env?: Record<string, string> },
): string {
  const run = cli(args, opts);
  expect(
    run.status,
    `atuin ${args.join(" ")} exited ${run.status}:\n${run.stderr}`,
  ).toBe(0);
  return run.stdout;
}

/** `atuin history start` + `end`: a real-CLI history write. */
function cliRecordCommand(home: string, command: string): void {
  const id = cliOk(["history", "start", command], { home }).trim();
  expect(id).not.toBe("");
  cliOk(["history", "end", id, "--exit", "0", "-d", "1000000"], { home });
}

function cliHistoryJson(home: string): { command?: string }[] {
  const out = cliOk(["history", "list", "--style", "json"], { home });
  return JSON.parse(out) as { command?: string }[];
}

function cliHistoryCommands(home: string): string[] {
  return cliHistoryJson(home)
    .map((entry) => entry.command)
    .filter((command): command is string => command !== undefined);
}

// ---------------------------------------------------------------------------
// Package-side helpers
// ---------------------------------------------------------------------------

function inspectHome(home: string) {
  return inspectAtuinState({
    backend: "direct",
    deps: createNodeDeps({ env: pkgEnv(home), cwd: home }),
  });
}

function packageHistoryCommands(home: string): string[] {
  const opened = openAtuinHistoryStore(join(home, "data", "history.db"));
  if (!opened.ok) {
    throw new Error(
      `history store unavailable: ${opened.unavailable.state} ${opened.unavailable.detail}`,
    );
  }
  try {
    return opened.store
      .queryEntries({
        context: { session: "", cwd: "", host: "" },
        modes: ["global"],
      })
      .map((entry) => entry.command);
  } finally {
    opened.store.close();
  }
}

/** Record one user command through the package's record-first pipeline. */
async function packageRecordCommand(
  home: string,
  command: string,
  cwd = home,
): Promise<{ notices: string[] }> {
  const notices: string[] = [];
  const recorder = createHistoryRecorder({
    deps: createNodeHistoryRecorderDeps({
      env: pkgEnv(home),
      cwd: home,
      hostname: "interop-host",
      username: "interop-user",
      notify: (message, level) => notices.push(`[${level}] ${message}`),
    }),
  });
  expect(recorder.status, recorder.detail ?? "").toBe("ready");
  try {
    const wrapped = recorder.wrapExec(
      { exec: async () => ({ exitCode: 0 }) },
      command,
      cwd,
    );
    await wrapped.exec(command, cwd, { onData: () => undefined });
  } finally {
    recorder.close();
  }
  return { notices };
}

function packageManualSync(home: string, syncAddress: string) {
  const service = createSyncService(
    createNodeSyncServiceDeps({
      env: pkgEnv(home, { ATUIN_SYNC_ADDRESS: syncAddress }),
      cwd: home,
      hostname: "interop-host",
      username: "interop-user",
      notify: () => undefined,
    }),
  );
  return service.manualSync();
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function injectFutureMigration(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      `INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time)
       VALUES (?, 'future migration', 1, ?, 0)`,
    ).run(99999999999999, Buffer.alloc(48, 0xab));
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Suite 1: local state interop (client CLI only)
// ---------------------------------------------------------------------------

describeCli("real Atuin CLI — local state interop", () => {
  it("inspects CLI-created stores as pinned-compatible with no auth yet", () => {
    const root = scratchDir("atuin-interop-state-");
    const home = join(root, "home");
    cliOk(["info"], { home });

    const snapshot = inspectHome(home);
    expect(snapshot.config.dataDir).toBe(join(home, "data"));
    for (const kind of ["history", "records", "meta"] as const) {
      expect(snapshot.stores[kind].state, kind).toBe("compatible");
      expect(snapshot.stores[kind].writeCompatible, kind).toBe(true);
    }
    expect(snapshot.auth.state).toBe("none");
    expect(snapshot.auth.loggedIn).toBe(false);
    expect(snapshot.key.state).toBe("missing");
    expect(snapshot.warnings).toEqual([]);
  }, 60_000);

  it("reads history rows the real CLI wrote into history.db", () => {
    const root = scratchDir("atuin-interop-read-");
    const home = join(root, "home");
    cliOk(["info"], { home });
    cliRecordCommand(home, "echo cli-to-package");

    expect(packageHistoryCommands(home)).toContain("echo cli-to-package");

    // The package's own inspection still reports the stores compatible.
    const snapshot = inspectHome(home);
    for (const kind of ["history", "records", "meta"] as const) {
      expect(snapshot.stores[kind].state, kind).toBe("compatible");
    }
    // `history start/end` also created the key file the package decodes.
    expect(snapshot.key.state).toBe("present");
  }, 60_000);

  it("is adopted by the real CLI when the package creates the stores", () => {
    const root = scratchDir("atuin-interop-adopt-");
    const home = join(root, "home");
    const dataDir = join(home, "data");

    // Package creates all three stores with the pinned 18.30.x schema.
    openMetaStore(join(dataDir, "meta.db"), createNodeMetaDeps()).close();
    openRecordsStore(
      join(dataDir, "records.db"),
      createNodeRecordsStoreDeps(),
    ).close();
    openHistoryWriteStore(
      join(dataDir, "history.db"),
      createNodeHistoryWriterDeps(),
    ).close();

    // The real CLI opens them without complaint and writes normally.
    expect(cli(["history", "list", "--cmd-only"], { home }).status).toBe(0);
    cliRecordCommand(home, "echo cli-adopts-package-stores");
    expect(cliHistoryCommands(home)).toContain(
      "echo cli-adopts-package-stores",
    );
    cliOk(["store", "status"], { home });

    // ...and the package still reads the CLI-written row afterwards.
    expect(packageHistoryCommands(home)).toContain(
      "echo cli-adopts-package-stores",
    );
    const snapshot = inspectHome(home);
    for (const kind of ["history", "records", "meta"] as const) {
      expect(snapshot.stores[kind].state, kind).toBe("compatible");
    }
  }, 60_000);

  it("refuses direct writes on a newer/unknown schema — and so does the real CLI", () => {
    const root = scratchDir("atuin-interop-schema-");
    const home = join(root, "home");
    const dataDir = join(home, "data");
    cliOk(["info"], { home });

    // Simulate a store written by a newer Atuin: an applied migration the
    // pinned 18.30.x set does not know.
    for (const file of ["history.db", "records.db", "meta.db"]) {
      injectFutureMigration(join(dataDir, file));
    }

    // Package write openers fail closed with visible typed errors.
    expect(() =>
      openHistoryWriteStore(
        join(dataDir, "history.db"),
        createNodeHistoryWriterDeps(),
      ),
    ).toThrowError(HistoryWriterError);
    expect(() =>
      openRecordsStore(
        join(dataDir, "records.db"),
        createNodeRecordsStoreDeps(),
      ),
    ).toThrowError(RecordsStoreError);
    expect(() =>
      openMetaStore(join(dataDir, "meta.db"), createNodeMetaDeps()),
    ).toThrowError(MetaStoreError);

    // Read paths report `incompatible`/`ahead`, never partial semantics.
    const opened = openAtuinHistoryStore(join(dataDir, "history.db"));
    expect(opened.ok).toBe(false);
    if (!opened.ok) {
      expect(opened.unavailable.state).toBe("incompatible");
      expect(opened.unavailable.mismatch).toBe("ahead");
    }
    const snapshot = inspectHome(home);
    for (const kind of ["history", "records", "meta"] as const) {
      expect(snapshot.stores[kind].state, kind).toBe("incompatible");
      expect(snapshot.stores[kind].writeCompatible, kind).toBe(false);
      expect(snapshot.stores[kind].mismatch, kind).toBe("ahead");
    }

    // The real CLI refuses the same database with its own visible error.
    const refused = cli(["history", "list", "--cmd-only"], { home });
    expect(refused.status).not.toBe(0);
    expect(`${refused.stdout}\n${refused.stderr}`).toMatch(/newer version/i);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Suite 2: sync against a real atuin-server (client + server binaries)
// ---------------------------------------------------------------------------

describeServer("sync interop with a real atuin-server", () => {
  let server: ChildProcess | undefined;
  let serverOutput = "";
  let serverUrl = "";
  let syncRoot = "";
  let homeA = "";
  let homeB = "";
  let accountKey = "";

  beforeAll(async () => {
    syncRoot = scratchDir("atuin-interop-sync-");
    const root = syncRoot;
    const port = await freePort();
    serverUrl = `http://127.0.0.1:${port}`;
    const dbPath = join(root, "server", "atuin-server.db");
    // sqlite cannot create intermediate directories — the db's parent must
    // exist before `atuin-server start` opens it.
    mkdirSync(join(root, "server"), { recursive: true });
    serverOutput = "";
    server = spawn(
      ATUIN_SERVER_BIN as string,
      ["start", "--host", "127.0.0.1", "--port", String(port)],
      {
        env: {
          ...baseEnv(),
          ATUIN_DB_URI: `sqlite:///${dbPath.replaceAll("\\", "/")}`,
          ATUIN_OPEN_REGISTRATION: "true",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    server.stdout?.on("data", (chunk: Buffer) => {
      serverOutput += chunk.toString("utf8");
    });
    server.stderr?.on("data", (chunk: Buffer) => {
      serverOutput += chunk.toString("utf8");
    });

    // Wait for the capabilities endpoint (unauthenticated probe).
    const deadline = Date.now() + 30_000;
    let ready = false;
    while (Date.now() < deadline && !ready) {
      try {
        const res = await fetch(`${serverUrl}/api/v0/capabilities`);
        ready = res.ok;
      } catch {
        // not up yet
      }
      if (!ready) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    expect(
      ready,
      `atuin-server did not become ready (exit=${server?.exitCode}):\n${serverOutput.slice(-2000)}`,
    ).toBe(true);

    // Machine A: real CLI creates state and registers/logs in for real.
    homeA = join(root, "home-a");
    cliOk(["info"], { home: homeA });
    cliOk(
      [
        "register",
        "-u",
        "interop-user",
        "-p",
        "interop-pass-123",
        "-e",
        "interop@example.com",
      ],
      { home: homeA, env: { ATUIN_SYNC_ADDRESS: serverUrl } },
    );
    accountKey = readFileSync(join(homeA, "data", "key"), "utf8").trim();
    expect(accountKey).not.toBe("");
  }, 60_000);

  afterAll(() => {
    server?.kill();
  });

  it("sees the real CLI's login session, key, and compatible stores", () => {
    const snapshot = inspectAtuinState({
      backend: "direct",
      deps: createNodeDeps({
        env: pkgEnv(homeA, { ATUIN_SYNC_ADDRESS: serverUrl }),
        cwd: homeA,
      }),
    });
    for (const kind of ["history", "records", "meta"] as const) {
      expect(snapshot.stores[kind].state, kind).toBe("compatible");
      expect(snapshot.stores[kind].writeCompatible, kind).toBe(true);
    }
    // Legacy (self-hosted) protocol + `session` meta key -> legacy auth.
    expect(snapshot.auth.state).toBe("legacy");
    expect(snapshot.auth.loggedIn).toBe(true);
    expect(snapshot.key.state).toBe("present");
  }, 60_000);

  it("backs up pre-existing CLI state on first mutation, then records", async () => {
    const command = "echo package-first-write";
    const { notices } = await packageRecordCommand(homeA, command);
    expect(notices.filter((n) => n.includes("failed"))).toEqual([]);

    // First-mutation backup: owner-only copies + manifest + COMPLETE.
    const backupDir = join(homeA, "data", BACKUP_DIR_NAME);
    expect(existsSync(join(backupDir, "COMPLETE"))).toBe(true);
    const manifest = JSON.parse(
      readFileSync(join(backupDir, "manifest.json"), "utf8"),
    ) as { sources: { role: string; backup: string }[] };
    const roles = manifest.sources.map((source) => source.role).sort();
    expect(roles).toEqual(["config", "history", "key", "meta", "records"]);
    for (const name of [
      "key",
      "meta.db",
      "history.db",
      "records.db",
      "config.toml",
    ]) {
      expect(existsSync(join(backupDir, name)), name).toBe(true);
    }

    // The backup captured PRE-mutation state: no package-written row.
    const stage = mkdtempSync(join(tmpdir(), "atuin-interop-bak-"));
    scratchDirs.push(stage);
    for (const suffix of ["", "-wal", "-shm"]) {
      const src = join(backupDir, `history.db${suffix}`);
      if (existsSync(src)) {
        copyFileSync(src, join(stage, `history.db${suffix}`));
      }
    }
    const backedUp = new DatabaseSync(join(stage, "history.db"), {
      readOnly: true,
    });
    try {
      const rows = backedUp.prepare("SELECT command FROM history").all() as {
        command: string;
      }[];
      expect(rows.map((row) => row.command)).not.toContain(command);
    } finally {
      backedUp.close();
    }

    // The live store has the package-written row (plaintext projection).
    expect(packageHistoryCommands(homeA)).toContain(command);
    // ...and the real CLI lists it too.
    expect(cliHistoryCommands(homeA)).toContain(command);
  }, 60_000);

  it("syncs package-written records through the real server to a second real CLI", async () => {
    const command = "echo package-sync-write";
    await packageRecordCommand(homeA, command);

    const result = await packageManualSync(homeA, serverUrl);
    expect(result.status).toBe("synced");
    expect(result.uploaded ?? 0).toBeGreaterThanOrEqual(1);

    // Real CLI on machine A reads the plaintext row and verifies the
    // encrypted store decrypts under the account key.
    expect(cliHistoryCommands(homeA)).toContain(command);
    cliOk(["store", "verify"], {
      home: homeA,
      env: { ATUIN_SYNC_ADDRESS: serverUrl },
    });

    // Machine B: a second real CLI install logs in with the same account
    // key and downloads — the package-produced record materializes there.
    homeB = join(syncRoot, "home-b");
    cliOk(["info"], { home: homeB });
    cliOk(
      [
        "login",
        "-u",
        "interop-user",
        "-p",
        "interop-pass-123",
        "-k",
        accountKey,
      ],
      { home: homeB, env: { ATUIN_SYNC_ADDRESS: serverUrl } },
    );
    cliOk(["sync"], { home: homeB, env: { ATUIN_SYNC_ADDRESS: serverUrl } });
    expect(cliHistoryCommands(homeB)).toContain(command);
  }, 120_000);

  it("downloads and materializes records the real CLI wrote on machine B", async () => {
    expect(homeB).not.toBe("");
    const command = "echo cli-sync-write";
    cliRecordCommand(homeB, command);
    cliOk(["sync"], { home: homeB, env: { ATUIN_SYNC_ADDRESS: serverUrl } });

    const result = await packageManualSync(homeA, serverUrl);
    expect(result.status).toBe("synced");
    expect(result.downloaded ?? 0).toBeGreaterThanOrEqual(1);
    expect(result.materialized ?? 0).toBeGreaterThanOrEqual(1);

    // The package materialized it into history.db; the real CLI on A sees it.
    expect(packageHistoryCommands(homeA)).toContain(command);
    expect(cliHistoryCommands(homeA)).toContain(command);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Suite 3: daemon IPC against a real `atuin daemon`
// ---------------------------------------------------------------------------

describeCli("daemon IPC interop with a real atuin daemon", () => {
  let daemon: ChildProcess | undefined;
  let home = "";
  let port = 0;

  beforeAll(async () => {
    const root = scratchDir("atuin-interop-daemon-");
    home = join(root, "home");
    cliOk(["info"], { home });
    // A history write creates the encryption key the daemon needs.
    cliRecordCommand(home, "echo daemon-seed");

    port = await freePort();
    daemon = spawn(ATUIN_BIN as string, ["daemon", "start"], {
      env: cliEnv(home, {
        ATUIN_DAEMON__TCP_PORT: String(port),
        ATUIN_DAEMON__PIDFILE_PATH: join(home, "data", "atuin-daemon.pid"),
      }),
      cwd: home,
      stdio: "ignore",
      windowsHide: true,
    });

    // Wait until `atuin daemon status` reports a healthy daemon.
    const deadline = Date.now() + 30_000;
    let running = false;
    while (Date.now() < deadline && !running) {
      const status = cli(["daemon", "status"], {
        home,
        env: {
          ATUIN_DAEMON__TCP_PORT: String(port),
          ATUIN_DAEMON__PIDFILE_PATH: join(home, "data", "atuin-daemon.pid"),
        },
      });
      running = status.stdout.includes("Daemon running");
      if (!running) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    expect(running, "atuin daemon did not become ready").toBe(true);
  }, 60_000);

  afterAll(async () => {
    if (daemon !== undefined && daemon.exitCode === null) {
      cli(["daemon", "stop"], {
        home,
        env: {
          ATUIN_DAEMON__TCP_PORT: String(port),
          ATUIN_DAEMON__PIDFILE_PATH: join(home, "data", "atuin-daemon.pid"),
        },
      });
      // Give the graceful stop a moment, then make sure the child is gone.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      if (daemon.exitCode === null) {
        daemon.kill();
      }
    }
  });

  it("verifies the pinned build handshake and round-trips a history record", async () => {
    const probe = await probeDaemonIpc(
      createNodeDaemonIpcDeps({
        env: pkgEnv(home, {
          ATUIN_DAEMON__TCP_PORT: String(port),
          ATUIN_DAEMON__PIDFILE_PATH: join(home, "data", "atuin-daemon.pid"),
        }),
        cwd: home,
      }),
    );
    expect(probe.kind).toBe("verified");
    if (probe.kind !== "verified") return;
    try {
      expect(probe.session.info.version).toMatch(/^18\.30\./);
      expect(probe.session.info.build).toContain("18.30.0");

      const status = await probe.session.status();
      expect(status.healthy).toBe(true);
      expect(status.version).toMatch(/^18\.30\./);

      const started = await probe.session.startHistory({
        timestampNs: BigInt(Date.now()) * 1_000_000n,
        command: "echo daemon-package-write",
        cwd: home,
        session: CLI_SESSION,
        hostname: "interop-host:interop-user",
        author: "interop-user",
        shell: "bash",
        authorKind: "user",
      });
      expect(started.id).toBeDefined();
      const ended = await probe.session.endHistory(
        started.id as string,
        0,
        1_000_000n,
      );
      expect(ended.recordId).toBeDefined();
    } finally {
      probe.session.close();
    }

    // The daemon wrote a real encrypted record; both the package's
    // read-only store and the real CLI's `history list` see the command.
    expect(packageHistoryCommands(home)).toContain("echo daemon-package-write");
    expect(cliHistoryCommands(home)).toContain("echo daemon-package-write");
  }, 60_000);
});
