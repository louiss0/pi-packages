/**
 * Pi-free user shell-command recorder for Atuin history (issue #56).
 *
 * Wraps Pi's local `BashOperations` transparently: the wrapped `exec`
 * delegates unchanged and, once the command finishes, records the FINAL
 * edited command text through the upstream write path —
 *
 *   1. storage filters (`history_filter`, `cwd_filter`, `secrets_filter`,
 *      `strip_trailing_whitespace`, `store_failed`) — filtered commands are
 *      never written and produce a redacted reason-only warning;
 *   2. record-first append to `records.db` (`store` table, encrypted
 *      `HistoryRecord::Create` payload, `(host, tag, idx)` arbitration);
 *   3. plaintext materialization into `history.db` (`insert or ignore`).
 *
 * Recording is gated on the Atuin backend being initialized: a compatible
 * `meta.db` with a session key (logged in) and a decodable key file. There
 * is deliberately no offline key generation — a missing key disables
 * recording. Every failure is reported through `notify` and never reaches
 * the shell execution path (fail-open).
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import {
  homedir,
  hostname as osHostname,
  userInfo as osUserInfo,
} from "node:os";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { AtuinKey } from "../crypto/key";
import {
  encryptSync,
  packEncryptedData,
  recordImplicitAssertion,
  type EnvelopeDeps,
} from "../crypto/envelope";
import {
  createNodeBackupDeps,
  ensureInitialBackup,
  type BackupDeps,
} from "../state/backup";
import { inspectConfig } from "../state/config";
import { resolveAtuinConfigLocation } from "../state/inspect";
import {
  META_KEY_HUB_SESSION,
  META_KEY_SESSION,
  openMetaStore,
  type MetaDb,
  type SqliteDatabase,
} from "../state/meta";
import { EXTENSION_NAME } from "../state/types";
import { nowNs as wallClockNowNs } from "../time";
import { openRecordsStore, type RecordsStore } from "../records/store";
import {
  createPendingTrackingStore,
  PendingHistoryRecords,
} from "./materialize";
import {
  AUTHOR_KIND_AGENT,
  AUTHOR_KIND_USER,
  HISTORY_RECORD_TAG,
  HISTORY_RECORD_VERSION,
  serializeHistoryCreateRecord,
  type HistoryRecordFields,
} from "./record";
import { uuidv7 } from "./session";
import {
  createHistoryEntryFilter,
  type HistoryDropReason,
} from "./storage-filter";
import { openHistoryWriteStore, type HistoryWriteStore } from "./writer";

// ---------------------------------------------------------------------------
// Host surface (all injected)
// ---------------------------------------------------------------------------

export type RecorderNotifyLevel = "info" | "warning" | "error";

export interface HistoryRecorderDeps {
  /** Effective environment (`ATUIN_*` and path vars). */
  env: Record<string, string | undefined>;
  /** User home directory; `undefined` when unresolvable. */
  homeDir: string | undefined;
  /** Pi session working directory (config/path resolution anchor). */
  cwd: string;
  /** `os.hostname()` result; `undefined` when the probe failed. */
  hostname: string | undefined;
  /** `os.userInfo().username`; `undefined` when the probe failed. */
  username: string | undefined;
  exists(path: string): boolean;
  /** Read a file as UTF-8; `undefined` when missing or unreadable. */
  readText(path: string): string | undefined;
  /** Create a directory recursively. */
  mkdir(path: string): void;
  /** Open a SQLite database read-write (meta + record stores). */
  openDatabase(path: string): SqliteDatabase;
  /** Wall clock in unix nanoseconds. */
  nowNs(): bigint;
  /** UUIDv7 generator (hyphenated); session/record/history ids derive from it. */
  generateId(): string;
  /** Async-safe warning sink (redacted messages only). */
  notify(message: string, level: RecorderNotifyLevel): void;
  /** Deps for the one-time pre-mutation backup. */
  backup: BackupDeps;
  /** Deterministic randomness for envelope encryption in tests. */
  envelope?: EnvelopeDeps;
}

// ---------------------------------------------------------------------------
// Shell operations seam (structural mirror of Pi's BashOperations)
// ---------------------------------------------------------------------------

export interface ShellExecOptions {
  onData: (data: Uint8Array) => void;
  signal?: AbortSignal;
  timeout?: number;
  env?: Record<string, string | undefined>;
}

export interface ShellExecResult {
  exitCode: number | null;
}

export interface ShellExecOperations {
  exec(
    command: string,
    cwd: string,
    options: ShellExecOptions,
  ): Promise<ShellExecResult>;
}

// ---------------------------------------------------------------------------
// Agent execution recording (issue #60)
// ---------------------------------------------------------------------------

/**
 * A content-free notice about a command that was filtered out or whose
 * record write failed. Deliberately carries only an enum drop reason or an
 * already-redacted error detail — never command text, secrets, or matched
 * patterns — so it is safe to aggregate and display.
 */
export type HistoryRecordNotice =
  | { kind: "filtered"; reason: HistoryDropReason | null }
  | { kind: "error"; detail: string };

/** Receives structured notices instead of ready-made warning strings. */
export type AgentNoticeReporter = (notice: HistoryRecordNotice) => void;

/**
 * One finished agent shell-tool execution, already correlated from Pi's
 * tool lifecycle events (final `tool_result` input + `tool_execution_end`).
 * Pi-free: the entrypoint/agent recorder adapts host events into this shape.
 */
export interface AgentCommandRecord {
  /** Final command text (the `tool_result` input's `command`). */
  command: string;
  /** Real execution working directory. */
  cwd: string;
  /** Actual shell family: `"bash"` or `"powershell"`. */
  shell: string;
  /** Command start, unix nanoseconds — the history row timestamp. */
  timestampNs: bigint;
  /** Elapsed nanoseconds (the tool's measured execution time). */
  durationNs: bigint;
  /** Observed exit code; `null` when unobserved (stored as `-1`). */
  exitCode: number | null;
}

/** Fixed agent identity recorded for tool executions (spec: author "pi"). */
export const AGENT_HISTORY_AUTHOR = "pi";

// ---------------------------------------------------------------------------
// Recorder
// ---------------------------------------------------------------------------

export type HistoryRecorderStatus = "ready" | "disabled";

export interface HistoryRecorder {
  readonly status: HistoryRecorderStatus;
  /** Why recording is disabled; `undefined` when `status` is "ready". */
  readonly detail?: string;
  /**
   * Wrap `ops` so each `exec` records `command`/`cwd` (the final edited
   * `user_bash` text) after it finishes. Transparent: arguments, output
   * streaming, cancellation, and the result pass through untouched.
   */
  wrapExec(
    ops: ShellExecOperations,
    command: string,
    cwd: string,
  ): ShellExecOperations;
  /**
   * Record one finished agent shell-tool execution through the same
   * filter → record-first → materialize pipeline as `wrapExec`, but with
   * agent attribution: `author = "pi"`, `author_kind = agent`, the actual
   * shell family, the real execution cwd, and no intent. `reporter`
   * receives structured notices (for per-run aggregation); when omitted,
   * notices become immediate redacted `deps.notify` warnings.
   */
  recordAgentExecution(
    input: AgentCommandRecord,
    reporter?: AgentNoticeReporter,
  ): void;
  /** Release meta/record-store handles; safe to call repeatedly. */
  close(): void;
}

export interface CreateHistoryRecorderInput {
  deps: HistoryRecorderDeps;
  /**
   * Shell family recorded in the `shell` column — the actual Pi executor.
   * `user_bash` always runs Pi's local bash operations, so the default is
   * `"bash"`.
   */
  shellName?: string;
}

interface RecorderConfig {
  dataDir: string;
  configFile: string;
  keyPath: string;
  metaDbPath: string;
  dbPath: string;
  recordStorePath: string;
}

interface SessionParts {
  session: string;
  cmdOrigin: string;
  author: string;
  intent?: string | undefined;
}

interface LazyStores {
  records: RecordsStore;
  history: HistoryWriteStore;
}

const MAX_IDX_ATTEMPTS = 100;
const UNKNOWN_EXIT = -1;

function nonempty(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

/** Port of upstream `normalize_optional_string` (trim; empty -> absent). */
function normalizeOptionalString(
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** Accept hyphenated or simple UUID text; return the hyphenated form. */
function uuidHyphenated(value: string): string | undefined {
  const hex = value.replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) return undefined;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function uuidSimple(value: string): string {
  return value.replaceAll("-", "");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class RecordingError extends Error {}

/**
 * Create the session-scoped recorder. Resolution is eager for the cheap
 * gates (config, meta session, key file, filter compile); stores, session
 * id, host id, and the one-time backup are resolved lazily on the first
 * recordable command so a `!` that is filtered out never creates files.
 */
export function createHistoryRecorder(
  input: CreateHistoryRecorderInput,
): HistoryRecorder {
  const { deps } = input;
  const shellName = input.shellName ?? "bash";

  /**
   * Warning delivery is best-effort: a throwing `notify` sink (e.g. a UI
   * bridge that fails in a headless run) must never break recording or the
   * shell execution it observes.
   */
  function safeNotify(message: string, level: RecorderNotifyLevel): void {
    try {
      deps.notify(message, level);
    } catch {
      /* notice sinks are best-effort */
    }
  }

  const disabled = (detail: string, warn: boolean): HistoryRecorder => {
    if (warn) {
      safeNotify(
        `${EXTENSION_NAME}: history recording disabled — ${detail}`,
        "warning",
      );
    }
    return makeDisabled(detail);
  };

  // -- config ---------------------------------------------------------------
  const location = resolveAtuinConfigLocation(deps);
  const config = inspectConfig({
    configFile: location.configFile,
    configDir: location.configDir,
    unconfiguredDataDir: location.unconfiguredDataDir,
    ctx: {
      env: deps.env,
      homeDir: deps.homeDir,
      cwd: deps.cwd,
      exists: deps.exists,
    },
    readText: deps.readText,
  });

  if (config.dataDir === "") {
    return disabled(
      "no Atuin data directory could be resolved (home directory unknown)",
      true,
    );
  }
  if (config.dbPath.kind !== "file" || config.recordStorePath.kind !== "file") {
    return disabled(
      `db_path/record_store_path resolve to non-file locations (${config.dbPath.kind}/${config.recordStorePath.kind})`,
      true,
    );
  }

  const resolved: RecorderConfig = {
    dataDir: config.dataDir,
    configFile: location.configFile,
    keyPath: config.keyPath,
    metaDbPath: config.metaDbPath,
    dbPath: config.dbPath.path,
    recordStorePath: config.recordStorePath.path,
  };

  // -- meta.db: must exist, be pinned-compatible, and hold a session ---------
  // A missing meta.db means Atuin was never initialized here — silent, like
  // upstream running without a configured backend.
  if (!deps.exists(resolved.metaDbPath)) {
    return disabled("meta.db does not exist (not logged in)", false);
  }

  let metaDb: MetaDb;
  try {
    metaDb = openMetaStore(resolved.metaDbPath, {
      exists: deps.exists,
      mkdir: deps.mkdir,
      openDatabase: deps.openDatabase,
    });
  } catch (error) {
    return disabled(
      `meta.db could not be opened: ${errorMessage(error)}`,
      true,
    );
  }

  const loggedIn =
    nonempty(metaDb.get(META_KEY_SESSION)) ||
    nonempty(metaDb.get(META_KEY_HUB_SESSION));
  if (!loggedIn) {
    metaDb.close();
    return disabled("no Atuin session in meta.db (not logged in)", false);
  }

  // -- encryption key: load only, never generate -----------------------------
  let key: AtuinKey;
  if (!deps.exists(resolved.keyPath)) {
    metaDb.close();
    return disabled(
      `no encryption key at ${resolved.keyPath} (recording requires login)`,
      true,
    );
  }
  const keyText = deps.readText(resolved.keyPath);
  if (keyText === undefined) {
    metaDb.close();
    return disabled(
      `encryption key at ${resolved.keyPath} could not be read`,
      true,
    );
  }
  try {
    key = AtuinKey.decode(keyText);
  } catch (error) {
    metaDb.close();
    return disabled(
      `encryption key at ${resolved.keyPath} cannot be decoded: ${errorMessage(error)}`,
      true,
    );
  }

  // -- storage filter (upstream config.toml settings via inspectConfig) ------
  const filterResult = createHistoryEntryFilter({
    historyFilter: config.historyFilters,
    cwdFilter: config.cwdFilters,
    secretsFilter: config.secretsFilter,
    stripTrailingWhitespace: config.stripTrailingWhitespace,
    storeFailed: config.storeFailed,
  });
  if (!filterResult.ok) {
    metaDb.close();
    return disabled(
      `invalid history filter config: ${filterResult.error}`,
      true,
    );
  }
  const filter = filterResult.filter;

  // -- pending materialization worklist (crash-safe reconciliation) ---------
  // Every appended history record id is tracked until its plaintext row is
  // confirmed written; the sync service's startup reconciliation replays any
  // ids left behind by a crash between the record-first and plaintext writes.
  const pending = new PendingHistoryRecords(metaDb, (message) =>
    deps.notify(`${EXTENSION_NAME}: ${message}`, "warning"),
  );

  // -- lazy per-session state -------------------------------------------------
  let closed = false;
  let stores: LazyStores | undefined;
  let backupDone = false;
  let hostId: string | undefined;
  let sessionParts: SessionParts | undefined;

  const storeDeps = {
    exists: deps.exists,
    mkdir: deps.mkdir,
    openDatabase: deps.openDatabase,
  };

  function warnDrop(reason: HistoryDropReason | null): void {
    safeNotify(
      `${EXTENSION_NAME}: command not recorded — filtered${
        reason !== null ? ` (${reason})` : ""
      }`,
      "warning",
    );
  }

  function warnError(detail: string): void {
    // Details never include command text — the pipeline only handles
    // encoded records, store rows, and config paths.
    safeNotify(
      `${EXTENSION_NAME}: failed to record command history: ${detail}`,
      "warning",
    );
  }

  /** Default notice sink: immediate redacted warnings via `deps.notify`. */
  function defaultReporter(notice: HistoryRecordNotice): void {
    if (notice.kind === "filtered") {
      warnDrop(notice.reason);
    } else {
      warnError(notice.detail);
    }
  }

  function ensureStores(): LazyStores {
    if (stores === undefined) {
      const records = createPendingTrackingStore(
        openRecordsStore(resolved.recordStorePath, storeDeps),
        pending,
      );
      let history: HistoryWriteStore;
      try {
        history = openHistoryWriteStore(resolved.dbPath, storeDeps);
      } catch (error) {
        records.close();
        throw error;
      }
      stores = { records, history };
    }
    return stores;
  }

  function ensureBackup(): void {
    if (backupDone) return;
    const files = [
      { role: "key", path: resolved.keyPath },
      { role: "meta", path: resolved.metaDbPath },
      { role: "history", path: resolved.dbPath },
      { role: "records", path: resolved.recordStorePath },
      ...(resolved.configFile !== ""
        ? [{ role: "config", path: resolved.configFile }]
        : []),
    ];
    ensureInitialBackup({
      dataDir: resolved.dataDir,
      files,
      deps: deps.backup,
    });
    backupDone = true;
  }

  /** One stable Atuin session id per Pi session (ATUIN_SESSION wins). */
  function sessionId(): string {
    const inherited = deps.env["ATUIN_SESSION"];
    return nonempty(inherited) ? inherited : deps.generateId();
  }

  /**
   * `meta.db` `host_id`, generated once like upstream `MetaStore::host_id`:
   * stored simple (hyphen-less); the store/assertion want hyphenated.
   */
  function hostIdHyphenated(): string {
    if (hostId !== undefined) return hostId;
    const raw = metaDb.get("host_id");
    if (raw !== undefined) {
      const parsed = uuidHyphenated(raw);
      if (parsed === undefined) {
        throw new RecordingError(
          `meta.db host_id is not a valid UUID: ${raw.slice(0, 8)}…`,
        );
      }
      hostId = parsed;
      return hostId;
    }
    const generated = uuidHyphenated(deps.generateId());
    if (generated === undefined) {
      throw new RecordingError("generated host id is not a valid UUID");
    }
    metaDb.set("host_id", uuidSimple(generated));
    hostId = generated;
    return hostId;
  }

  function sessionContext(): SessionParts {
    if (sessionParts !== undefined) return sessionParts;
    const host =
      normalizeOptionalString(deps.env["ATUIN_HOST_NAME"]) ??
      (nonempty(deps.hostname) ? deps.hostname : "unknown-host");
    const user =
      normalizeOptionalString(deps.env["ATUIN_HOST_USER"]) ??
      (nonempty(deps.username) ? deps.username : "unknown-user");
    const cmdOrigin = `${host}:${user}`;
    const parts: SessionParts = {
      session: sessionId(),
      cmdOrigin,
      // Upstream `History::new`: explicit author env, else the cmd_origin
      // user; intent likewise optional.
      author: normalizeOptionalString(deps.env["ATUIN_HISTORY_AUTHOR"]) ?? user,
      intent: normalizeOptionalString(deps.env["ATUIN_HISTORY_INTENT"]),
    };
    sessionParts = parts;
    return parts;
  }

  /** Encrypt + append to `records.db` with `(host, tag, idx)` retry. */
  function appendRecord(payload: Uint8Array, timestampNs: bigint): string {
    const { records } = ensureStores();
    const host = hostIdHyphenated();
    for (let attempt = 0; attempt < MAX_IDX_ATTEMPTS; attempt += 1) {
      const idx = (records.lastIdx(host, HISTORY_RECORD_TAG) ?? -1) + 1;
      const recordId = deps.generateId();
      const assertion = recordImplicitAssertion({
        id: recordId,
        idx,
        version: HISTORY_RECORD_VERSION,
        tag: HISTORY_RECORD_TAG,
        host,
      });
      const encrypted = encryptSync(payload, key, assertion, deps.envelope);
      const packed = packEncryptedData(encrypted);
      if (
        records.pushUnique({
          id: recordId,
          idx,
          host,
          tag: HISTORY_RECORD_TAG,
          timestampNs,
          version: HISTORY_RECORD_VERSION,
          data: packed.data,
          cek: packed.cek,
        })
      ) {
        return recordId;
      }
      // Lost the (host, tag, idx) race — recompute from the new tail.
    }
    throw new RecordingError(
      `could not claim a records.db series index after ${MAX_IDX_ATTEMPTS} attempts`,
    );
  }

  interface FinishedExecution {
    command: string;
    cwd: string;
    startedAtNs: bigint;
    endedAtNs: bigint;
    /** `null` when the executor reported no exit code (unknown -> -1). */
    exitCode: number | null;
  }

  /** Author/intent/shell attribution resolved against the session parts. */
  interface HistoryAttribution {
    author: string;
    authorKind: number;
    intent: string | undefined;
    shell: string;
  }

  type AttributionFor = (parts: SessionParts) => HistoryAttribution;

  /**
   * Shared write path for user `!` commands and agent tool executions:
   * storage filter → record-first encrypted append → plaintext
   * materialization. `attribution` decides who the row is attributed to;
   * `reporter` receives structured notices (default: immediate warnings).
   */
  function recordFinished(
    exec: FinishedExecution,
    attribution: AttributionFor,
    reporter: AgentNoticeReporter,
  ): void {
    if (closed) return;
    // A throwing reporter (e.g. the agent recorder's aggregation sink or a
    // failing UI bridge) is a notice-delivery failure, not a recording
    // failure — swallow it so the exec path stays fail-open.
    const safeReporter: AgentNoticeReporter = (notice) => {
      try {
        reporter(notice);
      } catch {
        /* notice sinks are best-effort */
      }
    };
    try {
      const exit = exec.exitCode ?? UNKNOWN_EXIT;
      const evaluation = filter.evaluate({
        command: exec.command,
        cwd: exec.cwd,
        exit,
      });
      if (!evaluation.store || evaluation.command === null) {
        safeReporter({ kind: "filtered", reason: evaluation.reason });
        return;
      }

      // First mutating write for this data dir: back up pre-existing state
      // before creating stores, writing host_id, or appending rows.
      ensureBackup();
      const { history } = ensureStores();
      const parts = sessionContext();
      const durationNs = exec.endedAtNs - exec.startedAtNs;
      const who = attribution(parts);

      const fields: HistoryRecordFields = {
        id: uuidSimple(deps.generateId()),
        timestampNs: exec.startedAtNs,
        durationNs,
        exit,
        command: evaluation.command,
        cwd: exec.cwd,
        session: parts.session,
        cmdOrigin: parts.cmdOrigin,
        author: who.author,
        intent: who.intent,
        shell: who.shell,
        authorKind: who.authorKind,
      };

      // Record-first: the encrypted records.db row is authoritative; the
      // plaintext history.db row is its materialization. A materialization
      // failure leaves a recoverable record — the pending worklist entry
      // added by the tracking store lets reconciliation replay it.
      const recordId = appendRecord(
        serializeHistoryCreateRecord(fields),
        exec.endedAtNs,
      );
      history.insertOrIgnore({
        id: fields.id,
        timestampNs: fields.timestampNs,
        durationNs: fields.durationNs,
        exit: fields.exit,
        command: fields.command,
        cwd: fields.cwd,
        session: fields.session,
        cmdOrigin: fields.cmdOrigin,
        author: fields.author,
        intent: fields.intent,
        shell: fields.shell,
        authorKind: fields.authorKind,
      });
      // Plaintext confirmed — the record no longer needs reconciliation.
      pending.remove([recordId]);
    } catch (error) {
      safeReporter({ kind: "error", detail: errorMessage(error) });
    }
  }

  /** User `!` attribution: session-resolved author/intent, user kind. */
  const userAttribution: AttributionFor = (parts) => ({
    author: parts.author,
    authorKind: AUTHOR_KIND_USER,
    intent: parts.intent,
    shell: shellName,
  });

  function wrapExec(
    ops: ShellExecOperations,
    command: string,
    cwd: string,
  ): ShellExecOperations {
    return {
      exec: async (execCommand, execCwd, options) => {
        const startedAtNs = deps.nowNs();
        // Cancelled before the process starts is never recorded (upstream
        // `cancel_history_entry` drops the pending entry).
        const abortedAtStart = options?.signal?.aborted === true;
        try {
          const result = await ops.exec(execCommand, execCwd, options);
          if (!abortedAtStart) {
            recordFinished(
              {
                command,
                cwd,
                startedAtNs,
                endedAtNs: deps.nowNs(),
                exitCode: result.exitCode,
              },
              userAttribution,
              defaultReporter,
            );
          }
          return result;
        } catch (error) {
          // An abort mid-run means the command started but its exit is
          // unknown — record the -1 sentinel. Other throws mean the command
          // never completed (e.g. missing cwd) and are not recorded.
          if (!abortedAtStart && options?.signal?.aborted === true) {
            recordFinished(
              {
                command,
                cwd,
                startedAtNs,
                endedAtNs: deps.nowNs(),
                exitCode: null,
              },
              userAttribution,
              defaultReporter,
            );
          }
          throw error;
        }
      },
    };
  }

  function recordAgentExecution(
    input: AgentCommandRecord,
    reporter?: AgentNoticeReporter,
  ): void {
    // Agent attribution is fixed by spec: author "pi", author_kind agent,
    // the actual shell family, real cwd, and never an inferred intent —
    // ATUIN_HISTORY_AUTHOR/INTENT env overrides apply to user commands only.
    const attribution: AttributionFor = () => ({
      author: AGENT_HISTORY_AUTHOR,
      authorKind: AUTHOR_KIND_AGENT,
      intent: undefined,
      shell: input.shell,
    });
    recordFinished(
      {
        command: input.command,
        cwd: input.cwd,
        startedAtNs: input.timestampNs,
        endedAtNs: input.timestampNs + input.durationNs,
        exitCode: input.exitCode,
      },
      attribution,
      reporter ?? defaultReporter,
    );
  }

  function close(): void {
    if (closed) return;
    closed = true;
    try {
      stores?.history.close();
    } catch {
      /* best effort */
    }
    try {
      stores?.records.close();
    } catch {
      /* best effort */
    }
    stores = undefined;
    try {
      metaDb.close();
    } catch {
      /* best effort */
    }
  }

  return {
    status: "ready",
    wrapExec,
    recordAgentExecution,
    close,
  };
}

function makeDisabled(detail: string): HistoryRecorder {
  return {
    status: "disabled",
    detail,
    wrapExec: (ops) => ops,
    recordAgentExecution: () => undefined,
    close: () => undefined,
  };
}

// ---------------------------------------------------------------------------
// Production deps
// ---------------------------------------------------------------------------

function readTextFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function probeHostname(): string | undefined {
  try {
    const value = osHostname();
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

function probeUsername(): string | undefined {
  try {
    const value = osUserInfo().username;
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

function openNodeDatabase(path: string): SqliteDatabase {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000");
  return {
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const stmt = db.prepare(sql);
      const bind = (params: unknown[]) => params as SQLInputValue[];
      return {
        run: (...params) => stmt.run(...bind(params)),
        all: (...params) =>
          stmt.all(...bind(params)) as Record<string, unknown>[],
        get: (...params) =>
          stmt.get(...bind(params)) as Record<string, unknown> | undefined,
      };
    },
    close: () => db.close(),
  };
}

/**
 * Real host dependencies for `createHistoryRecorder`. `cwd` must be the Pi
 * session working directory; `notify` is typically `ctx.ui.notify`.
 */
export function createNodeHistoryRecorderDeps(
  overrides: Partial<HistoryRecorderDeps> = {},
): HistoryRecorderDeps {
  let home: string | undefined;
  try {
    home = homedir() || undefined;
  } catch {
    home = undefined;
  }
  return {
    env: process.env as Record<string, string | undefined>,
    homeDir: home,
    cwd: process.cwd(),
    hostname: probeHostname(),
    username: probeUsername(),
    exists: (path) => existsSync(path),
    readText: readTextFile,
    mkdir: (path) => {
      mkdirSync(path, { recursive: true });
    },
    openDatabase: openNodeDatabase,
    nowNs: wallClockNowNs,
    generateId: uuidv7,
    notify: () => undefined,
    backup: createNodeBackupDeps(),
    ...overrides,
  };
}
