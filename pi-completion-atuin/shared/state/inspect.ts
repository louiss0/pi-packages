/**
 * Pi-free orchestrator that assembles the full Atuin state snapshot rendered
 * by `/atuin`: path/env resolution, effective config, per-store schema state,
 * auth/key/daemon status — all read-only and secret-free.
 *
 * Every host interaction is injected through `AtuinInspectDeps` so tests run
 * against fixtures; `createNodeDeps()` wires the real `node:fs`,
 * `node:sqlite`, and `process` implementations.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { readBytesFile, readTextFile } from "../node-host";
import type { AtuinBackend } from "../settings";
import { inspectConfig } from "./config";
import {
  configPath,
  shadowedLegacyConfig,
  shadowedLegacyDataDir,
  unconfiguredDataDir,
  type AtuinPathContext,
} from "./paths";
import { PINNED_SCHEMA } from "./schema";
import { inspectStore, type SqliteOpener, type SqliteReader } from "./store";
import {
  PINNED_ATUIN_VERSION,
  type AtuinAuthInspection,
  type AtuinAuthState,
  type AtuinDaemonInspection,
  type AtuinKeyInspection,
  type AtuinPathInspection,
  type AtuinSecretEnvFlags,
  type AtuinStateSnapshot,
  type AtuinStoreInspection,
  type AtuinStoreKind,
} from "./types";

export interface AtuinInspectDeps {
  env: Record<string, string | undefined>;
  homeDir: string | undefined;
  cwd: string;
  /** Filesystem existence check. */
  exists: (path: string) => boolean;
  /** Read a file as UTF-8; `undefined` when missing or unreadable. */
  readText: (path: string) => string | undefined;
  /** Read a file as bytes; `undefined` when missing or unreadable. */
  readBytes: (path: string) => Uint8Array | undefined;
  /** Open a SQLite database read-only (`node:sqlite` in production). */
  openSqlite: SqliteOpener;
  /** Whether a process id is currently alive. */
  pidAlive: (pid: number) => boolean;
  /** Effective uid for `$TMPDIR/atuin-$UID` socket paths (0 on Windows). */
  uid: number;
  /** True on Windows, where the daemon uses TCP instead of Unix sockets. */
  isWindows: boolean;
  now: () => Date;
}

const STORE_KINDS: readonly AtuinStoreKind[] = ["history", "records", "meta"];

function envFlag(
  env: Record<string, string | undefined>,
  name: string,
): boolean {
  return nonempty(env[name]);
}

function nonempty(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

// ---------------------------------------------------------------------------
// Daemon socket-path candidates — port of `settings/daemon.rs`
// ---------------------------------------------------------------------------

/**
 * Candidate Unix socket paths in upstream's `potential_socket_paths` order:
 * configured path, systemd runtime path, `$TMPDIR/atuin-$UID/atuin.sock`,
 * legacy runtime/data-dir paths, then the envless `/tmp` fallback.
 */
export function daemonSocketCandidates(input: {
  configuredSocketPath?: string;
  systemdSocket: boolean;
  env: Record<string, string | undefined>;
  homeDir: string | undefined;
  uid: number;
}): string[] {
  const { configuredSocketPath, systemdSocket, env, homeDir, uid } = input;
  if (configuredSocketPath !== undefined) {
    return [configuredSocketPath];
  }

  const candidates: string[] = [];
  const runtimeDir = env["XDG_RUNTIME_DIR"];
  const runtimeSocket =
    nonempty(runtimeDir) && isAbsolutePath(runtimeDir)
      ? join(runtimeDir, "atuin.sock")
      : undefined;

  if (systemdSocket && runtimeSocket !== undefined) {
    candidates.push(runtimeSocket);
  }

  // `$TMPDIR/atuin-$UID/atuin.sock`, `/tmp` when TMPDIR is unset or relative.
  const tmpdir = env["TMPDIR"];
  const tmp = nonempty(tmpdir) && isAbsolutePath(tmpdir) ? tmpdir : "/tmp";
  const primary = join(tmp, `atuin-${uid}`, "atuin.sock");
  candidates.push(primary);

  // Legacy path: `$XDG_RUNTIME_DIR/atuin.sock`, else the legacy data dir.
  // Skipped when it duplicates the systemd runtime path already listed.
  if (runtimeSocket === undefined || candidates[0] !== runtimeSocket) {
    if (runtimeSocket !== undefined) {
      candidates.push(runtimeSocket);
    } else {
      const xdgData = env["XDG_DATA_HOME"];
      const legacyData =
        nonempty(xdgData) && isAbsolutePath(xdgData)
          ? join(xdgData, "atuin")
          : homeDir !== undefined && homeDir !== ""
            ? join(homeDir, ".local", "share", "atuin")
            : undefined;
      if (legacyData !== undefined) {
        candidates.push(join(legacyData, "atuin.sock"));
      }
    }
  }

  // Envless fallback: `/tmp/atuin-$UID/atuin.sock` when TMPDIR pointed elsewhere.
  if (tmp !== "/tmp") {
    candidates.push(join("/tmp", `atuin-${uid}`, "atuin.sock"));
  }

  return candidates;
}

function isAbsolutePath(path: string): boolean {
  return (
    path.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(path) ||
    path.startsWith("\\\\")
  );
}

// ---------------------------------------------------------------------------
// Pidfile parsing — port of `service/pidfile.rs`
// ---------------------------------------------------------------------------

export interface PidfileInfo {
  pid: number;
  /** Daemon version from the `v1` JSON payload, when present. */
  version?: string;
  /** Socket path recorded by the daemon, when present. */
  socketPath?: string;
  /** True when the file used the current `v1` format. */
  v1: boolean;
}

/**
 * Parse an Atuin daemon pidfile. Format:
 *
 * ```text
 * <pid>
 * v1
 * <JSON PidfileInfo>
 * ```
 *
 * Older daemons wrote `<pid>` then a version line; those still yield a pid.
 *
 * Path fields (`socket_path`, `program`) use upstream's `AutoOsString`
 * serde_with converter (`atuin-common/src/string/auto_os_string.rs`): a
 * UTF-8 path serializes as `{"Utf8": "…"}` — not a bare string — and a
 * non-UTF-8 path as `{"NonUtf8": {"Unix": [bytes]}}` / `{"NonUtf8":
 * {"Windows": "…"}}`. Bare strings are still accepted for pidfiles written
 * by other tools; `NonUtf8` paths cannot be represented faithfully as a JS
 * string and decode to `undefined`.
 */
export function parsePidfile(contents: string): PidfileInfo | undefined {
  const lines = contents.split("\n");
  const pidLine = lines[0]?.trim();
  if (pidLine === undefined || pidLine === "") {
    return undefined;
  }
  const pid = Number.parseInt(pidLine, 10);
  if (!Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  const format = lines[1]?.trim();
  if (format !== "v1") {
    return { pid, v1: false };
  }
  const payload = lines.slice(2).join("\n").trim();
  if (payload === "") {
    return { pid, v1: true };
  }
  try {
    const info = JSON.parse(payload) as {
      version?: unknown;
      socket_path?: unknown;
    };
    const socketPath = decodeAutoOsString(info.socket_path);
    return {
      pid,
      v1: true,
      ...(typeof info.version === "string" ? { version: info.version } : {}),
      ...(socketPath !== undefined ? { socketPath } : {}),
    };
  } catch {
    return { pid, v1: true };
  }
}

/**
 * Decode an `AutoOsString`-encoded pidfile path field: `{"Utf8": "…"}` (the
 * shape real daemons write), a bare string, or `null`/absent. `NonUtf8`
 * encodings yield `undefined` — a JS string cannot carry arbitrary OS bytes.
 */
function decodeAutoOsString(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "object" && value !== null) {
    const utf8 = (value as { Utf8?: unknown }).Utf8;
    if (typeof utf8 === "string") {
      return utf8;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Auth — read-only mirror of `Settings::resolve_sync_auth`
// ---------------------------------------------------------------------------

const HUB_TOKEN_PREFIX = "atapi_";

interface MetaRows {
  loggedIn: boolean;
  session: boolean;
  hubSession: boolean;
  hubTokenIsHub: boolean;
  syncTurnedOff: boolean;
  hostId?: string;
  lastSync?: string;
  latestVersion?: string;
}

function readMetaRows(
  metaPath: string,
  deps: AtuinInspectDeps,
): MetaRows | undefined {
  let db: SqliteReader;
  try {
    db = deps.openSqlite(metaPath);
  } catch {
    return undefined;
  }
  try {
    const rows = db.all("SELECT key, value FROM meta");
    const byKey = new Map<string, string>();
    for (const row of rows) {
      const key = row["key"];
      const value = row["value"];
      if (typeof key === "string" && typeof value === "string") {
        byKey.set(key, value);
      }
    }
    const session = byKey.has("session");
    const hubSession = byKey.has("hub_session");
    const hostId = byKey.get("host_id");
    const lastSync = byKey.get("last_sync_time");
    const latestVersion = byKey.get("latest_version");
    return {
      loggedIn: session || hubSession,
      session,
      hubSession,
      // `is_hub_token`: only the prefix is inspected; the token itself is
      // never retained.
      hubTokenIsHub: (byKey.get("hub_session") ?? "").startsWith(
        HUB_TOKEN_PREFIX,
      ),
      syncTurnedOff: byKey.has("sync_turned_off"),
      ...(hostId !== undefined ? { hostId } : {}),
      ...(lastSync !== undefined ? { lastSync } : {}),
      ...(latestVersion !== undefined ? { latestVersion } : {}),
    };
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

function resolveAuthState(
  protocol: AtuinStateSnapshot["config"]["protocol"],
  meta: MetaRows,
): AtuinAuthState {
  if (protocol === "unknown") {
    return meta.loggedIn ? "unknown" : "none";
  }
  if (protocol !== "hub") {
    return meta.session ? "legacy" : "none";
  }
  if (meta.hubSession && meta.hubTokenIsHub) {
    return "hub";
  }
  if (meta.session) {
    return "hub-cli";
  }
  return "none";
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

export interface InspectAtuinInput {
  /** Extension backend setting (`auto` | `direct` | `cli`). */
  backend: AtuinBackend;
  deps: AtuinInspectDeps;
}

export interface AtuinConfigLocation {
  /** Effective Atuin home (`ATUIN_HOME` or `~/.atuin`); "" when unresolvable. */
  atuinHome: string;
  /** True when `atuinHome` came from `ATUIN_HOME`. */
  atuinHomeFromEnv: boolean;
  /** Effective `config.toml` path; "" when no home/env location resolves. */
  configFile: string;
  /** Directory containing `configFile`; "" when `configFile` is "". */
  configDir: string;
  /** Unconfigured `data_dir` location used as `inspectConfig` input. */
  unconfiguredDataDir: string;
}

/**
 * Resolve the config-file location and unconfigured data dir from env, home,
 * and cwd — the shared first step of state inspection and of any consumer
 * that only needs effective settings (e.g. inline completion).
 */
export function resolveAtuinConfigLocation(
  deps: Pick<AtuinInspectDeps, "env" | "homeDir" | "cwd" | "exists">,
): AtuinConfigLocation {
  const pathCtx: AtuinPathContext = {
    env: deps.env,
    homeDir: deps.homeDir,
    cwd: deps.cwd,
    exists: deps.exists,
  };
  const atuinHomePath = (() => {
    const envHome = deps.env["ATUIN_HOME"];
    if (nonempty(envHome) && isAbsolutePath(envHome)) {
      return { path: envHome, fromEnv: true };
    }
    return deps.homeDir !== undefined && deps.homeDir !== ""
      ? { path: join(deps.homeDir, ".atuin"), fromEnv: false }
      : undefined;
  })();
  const configFile =
    configPath(pathCtx, "config.toml") ??
    (atuinHomePath !== undefined
      ? join(atuinHomePath.path, "config.toml")
      : "");
  const configDir = configFile === "" ? "" : dirname(configFile);
  const unconfigured = unconfiguredDataDir(pathCtx);
  return {
    atuinHome: atuinHomePath?.path ?? "",
    atuinHomeFromEnv: atuinHomePath?.fromEnv ?? false,
    configFile,
    configDir,
    unconfiguredDataDir: unconfigured ?? "",
  };
}

export function inspectAtuinState(
  input: InspectAtuinInput,
): AtuinStateSnapshot {
  const { backend, deps } = input;
  const warnings: string[] = [];

  const pathCtx: AtuinPathContext = {
    env: deps.env,
    homeDir: deps.homeDir,
    cwd: deps.cwd,
    exists: deps.exists,
  };

  // -- paths ---------------------------------------------------------------
  const location = resolveAtuinConfigLocation(deps);
  const unconfigured =
    location.unconfiguredDataDir === ""
      ? undefined
      : location.unconfiguredDataDir;
  const shadowedConfig = shadowedLegacyConfig(pathCtx);
  const shadowedData =
    unconfigured !== undefined
      ? shadowedLegacyDataDir(pathCtx, unconfigured)
      : undefined;

  const paths: AtuinPathInspection = {
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
    atuinHome: location.atuinHome,
    atuinHomeFromEnv: location.atuinHomeFromEnv,
    configFile: location.configFile,
    configDir: location.configDir,
    unconfiguredDataDir: location.unconfiguredDataDir,
    ...(shadowedConfig !== undefined
      ? { shadowedLegacyConfig: shadowedConfig }
      : {}),
    ...(shadowedData !== undefined
      ? { shadowedLegacyDataDir: shadowedData }
      : {}),
  };
  if (shadowedConfig !== undefined) {
    warnings.push(
      `legacy config ${shadowedConfig} is shadowed by ${location.configFile}`,
    );
  }
  if (shadowedData !== undefined) {
    warnings.push(
      `legacy data dir ${shadowedData} is shadowed by ${unconfigured}`,
    );
  }

  // -- config ---------------------------------------------------------------
  const config = inspectConfig({
    configFile: location.configFile,
    configDir: location.configDir,
    unconfiguredDataDir: location.unconfiguredDataDir,
    ctx: pathCtx,
    readText: deps.readText,
  });
  warnings.push(...config.warnings);

  // -- stores ----------------------------------------------------------------
  const storeLocations: Record<
    AtuinStoreKind,
    Parameters<typeof inspectStore>[1]
  > = {
    history: config.dbPath,
    records: config.recordStorePath,
    meta: { kind: "file", path: config.metaDbPath },
  };
  const stores = {} as Record<AtuinStoreKind, AtuinStoreInspection>;
  for (const kind of STORE_KINDS) {
    stores[kind] = inspectStore(kind, storeLocations[kind], {
      exists: deps.exists,
      openSqlite: deps.openSqlite,
    });
  }

  // -- auth ------------------------------------------------------------------
  const metaStore = stores.meta;
  let auth: AtuinAuthInspection;
  if (metaStore.state === "missing") {
    auth = {
      state: "none",
      loggedIn: false,
      syncChoice: "enabled",
      detail: "meta store does not exist yet",
    };
  } else if (
    metaStore.state !== "compatible" ||
    metaStore.locationKind !== "file"
  ) {
    auth = {
      state: "unknown",
      loggedIn: false,
      syncChoice: "unknown",
      detail: `meta store state is ${metaStore.state}`,
    };
  } else {
    const meta = readMetaRows(metaStore.location, deps);
    if (meta === undefined) {
      auth = {
        state: "unknown",
        loggedIn: false,
        syncChoice: "unknown",
        detail: "meta store could not be read",
      };
    } else {
      auth = {
        state: resolveAuthState(config.protocol, meta),
        loggedIn: meta.loggedIn,
        syncChoice: meta.syncTurnedOff ? "disabled" : "enabled",
        ...(meta.hostId !== undefined ? { hostId: meta.hostId } : {}),
        ...(meta.lastSync !== undefined ? { lastSync: meta.lastSync } : {}),
      };
    }
  }

  // -- key -------------------------------------------------------------------
  const keyBytes = deps.exists(config.keyPath)
    ? deps.readBytes(config.keyPath)
    : undefined;
  const key: AtuinKeyInspection = {
    path: config.keyPath,
    state:
      keyBytes === undefined
        ? deps.exists(config.keyPath)
          ? "unreadable"
          : "missing"
        : "present",
    envOverride: envFlag(deps.env, "ATUIN_ENCRYPTION_KEY"),
  };

  // -- daemon ------------------------------------------------------------------
  const daemon = inspectDaemon(config, deps, warnings);

  // -- environment -------------------------------------------------------------
  const environment = {
    atuinHome: envFlag(deps.env, "ATUIN_HOME"),
    atuinConfigDir: envFlag(deps.env, "ATUIN_CONFIG_DIR"),
    xdgConfigHome: envFlag(deps.env, "XDG_CONFIG_HOME"),
    xdgDataHome: envFlag(deps.env, "XDG_DATA_HOME"),
    secrets: {
      session: envFlag(deps.env, "ATUIN_SESSION"),
      apiToken: envFlag(deps.env, "ATUIN_API_TOKEN"),
      encryptionKey: envFlag(deps.env, "ATUIN_ENCRYPTION_KEY"),
    } satisfies AtuinSecretEnvFlags,
  };

  return {
    pinnedVersion: PINNED_ATUIN_VERSION,
    inspectedAt: deps.now().toISOString(),
    paths,
    environment,
    config,
    auth,
    key,
    backend: {
      configured: backend,
      resolved: backend === "cli" ? "cli" : "direct",
    },
    daemon,
    stores,
    warnings,
  };
}

function inspectDaemon(
  config: AtuinStateSnapshot["config"],
  deps: AtuinInspectDeps,
  warnings: string[],
): AtuinDaemonInspection {
  const pidfilePath = config.daemonPidfilePath;
  const base: AtuinDaemonInspection = {
    enabled: config.daemonEnabled,
    autostart: config.daemonAutostart,
    systemdSocket: config.daemonSystemdSocket,
    ...(config.daemonSocketPath !== undefined
      ? { configuredSocketPath: config.daemonSocketPath }
      : {}),
    pidfilePath,
    tcpPort: config.daemonTcpPort,
    state: "unknown",
    socketExists: false,
  };

  // Socket candidates only exist on Unix; Windows daemons speak TCP.
  let socketPath: string | undefined;
  let socketExists = false;
  if (!deps.isWindows) {
    const candidates = daemonSocketCandidates({
      ...(config.daemonSocketPath !== undefined
        ? { configuredSocketPath: config.daemonSocketPath }
        : {}),
      systemdSocket: config.daemonSystemdSocket,
      env: deps.env,
      homeDir: deps.homeDir,
      uid: deps.uid,
    });
    const existing = candidates.find((candidate) => deps.exists(candidate));
    socketExists = existing !== undefined;
    // Prefer the pidfile-recorded path when present (filled in below), then
    // any existing candidate, then the preferred (first) candidate.
    socketPath = existing ?? candidates[0];
  }

  const pidfileText = deps.exists(pidfilePath)
    ? deps.readText(pidfilePath)
    : undefined;
  if (pidfileText === undefined) {
    return {
      ...base,
      state: deps.exists(pidfilePath) ? "unknown" : "not-running",
      ...(socketPath !== undefined ? { socketPath } : {}),
      socketExists,
      ...(deps.exists(pidfilePath)
        ? { detail: "pidfile exists but could not be read" }
        : {}),
    };
  }

  const info = parsePidfile(pidfileText);
  if (info === undefined) {
    return {
      ...base,
      state: "unknown",
      ...(socketPath !== undefined ? { socketPath } : {}),
      socketExists,
      detail: "pidfile is not parseable",
    };
  }

  // A live pidfile-recorded socket path wins for display.
  const recordedSocket = info.socketPath;
  if (recordedSocket !== undefined) {
    socketPath = recordedSocket;
    socketExists = deps.exists(recordedSocket);
  }

  if (!deps.pidAlive(info.pid)) {
    return {
      ...base,
      state: "not-running",
      pid: info.pid,
      ...(info.version !== undefined ? { version: info.version } : {}),
      ...(socketPath !== undefined ? { socketPath } : {}),
      socketExists,
      detail:
        "pidfile references a process that is not running (stale pidfile)",
    };
  }

  if (!config.daemonEnabled) {
    warnings.push(
      `daemon process ${info.pid} is running but [daemon] enabled is false`,
    );
  }

  return {
    ...base,
    state: "running",
    pid: info.pid,
    ...(info.version !== undefined ? { version: info.version } : {}),
    ...(socketPath !== undefined ? { socketPath } : {}),
    socketExists,
    detail: "pidfile + pid liveness heuristic — not verified via daemon IPC",
  };
}

// ---------------------------------------------------------------------------
// Production deps
// ---------------------------------------------------------------------------

function openNodeSqlite(path: string): SqliteReader {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 1000");
  return {
    all: (sql) => db.prepare(sql).all() as Record<string, unknown>[],
    close: () => {
      db.close();
    },
  };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but is owned by someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Real host dependencies for `inspectAtuinState`. */
export function createNodeDeps(
  overrides?: Partial<AtuinInspectDeps>,
): AtuinInspectDeps {
  return {
    env: process.env as Record<string, string | undefined>,
    homeDir: (() => {
      try {
        return homedir() || undefined;
      } catch {
        return undefined;
      }
    })(),
    cwd: process.cwd(),
    exists: (path) => existsSync(path),
    readText: readTextFile,
    readBytes: readBytesFile,
    openSqlite: openNodeSqlite,
    pidAlive,
    uid: typeof process.getuid === "function" ? process.getuid() : 0,
    isWindows: process.platform === "win32",
    now: () => new Date(),
    ...overrides,
  };
}

// `PINNED_SCHEMA` is re-exported for consumers that want the pin without
// reaching into the schema module.
export { PINNED_SCHEMA };
