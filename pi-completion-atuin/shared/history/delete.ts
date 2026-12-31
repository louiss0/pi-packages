/**
 * Pi-free picker deletion for Atuin history (issue #64).
 *
 * Deletes exactly one execution row — user- or agent-authored — through the
 * same record-first pipeline the recorder uses:
 *
 *   1. storage gates resolve eagerly at creation (config, meta.db session,
 *      key file) exactly like `createHistoryRecorder`;
 *   2. per call, the daemon-coexistence gate runs BEFORE any mutation
 *      (issue #68): when `[daemon] enabled` is set and daemon IPC verifies
 *      a pinned daemon, the delete routes through `DeleteHistory` exactly
 *      like upstream `delete_history_entries`; when the daemon cannot be
 *      verified (or the pidfile reports a live pid IPC cannot confirm) the
 *      call fails closed with a visible `blocked` outcome and explicit
 *      `atuin` CLI instructions instead of racing the daemon's own store
 *      writes;
 *   3. an encrypted `HistoryRecord::Delete` tombstone is appended to
 *      `records.db` FIRST (authoritative; tracked in the pending
 *      worklist), then the plaintext `history.db` row is removed SECOND.
 *      A plaintext-removal failure leaves the tombstone pending for the
 *      materializer's crash-safe reconciliation — the delete is durable
 *      either way;
 *   4. propagation needs no extra step: the tombstone rides the same
 *      `(host, tag, idx)` records.db series the sync service uploads, and
 *      remote peers materialize it like any other record.
 *
 * There is deliberately no confirmation prompt and no storage filter —
 * deletion is explicit user intent on a row the picker already showed.
 */

import { AtuinKey } from "../crypto/key";
import {
  encryptSync,
  packEncryptedData,
  recordImplicitAssertion,
} from "../crypto/envelope";
import { ensureInitialBackup } from "../state/backup";
import { inspectConfig } from "../state/config";
import { parsePidfile, resolveAtuinConfigLocation } from "../state/inspect";
import {
  META_KEY_HUB_SESSION,
  META_KEY_SESSION,
  openMetaStore,
  type MetaDb,
} from "../state/meta";
import { EXTENSION_NAME } from "../state/types";
import { uuidHyphenated } from "../uuid";
import { openRecordsStore, type RecordsStore } from "../records/store";
import {
  createDaemonIpcProbe,
  daemonBlockedInstructions,
  safeDaemonProbe,
  type DaemonProbe,
  type DaemonRoute,
} from "../daemon/routing";
import { defaultPidAlive } from "../sync/lease";
import {
  createPendingTrackingStore,
  PendingHistoryRecords,
} from "./materialize";
import {
  HISTORY_RECORD_TAG,
  HISTORY_RECORD_VERSION,
  serializeHistoryDeleteRecord,
} from "./record";
import {
  createNodeHistoryRecorderDeps,
  type HistoryRecorderDeps,
} from "./recorder";
import { openHistoryWriteStore, type HistoryWriteStore } from "./writer";

// ---------------------------------------------------------------------------
// Deleter
// ---------------------------------------------------------------------------

/** Liveness probe for the daemon pidfile check (injected for tests). */
export type HistoryDeletePidAlive = (pid: number) => boolean;

export interface HistoryDeleteDeps extends HistoryRecorderDeps {
  pidAlive: HistoryDeletePidAlive;
  /**
   * Daemon IPC probe for the coexistence gate (issue #68). When provided,
   * a verified daemon session routes the delete through `DeleteHistory`;
   * when absent the gate falls back to the pidfile-liveness heuristic.
   */
  probeDaemon?: DaemonProbe;
}

/**
 * Result of one `deleteEntry` call:
 *
 * - `deleted` — tombstone appended AND plaintext row removed.
 * - `tombstoned` — the tombstone is durable in `records.db` but plaintext
 *   removal failed; the pending worklist carries the record id so the next
 *   materialization pass converges the row away.
 * - `unavailable` — the deleter is disabled (not logged in, unreadable
 *   key/stores); nothing was attempted.
 * - `blocked` — the daemon is enabled but its state could not be verified
 *   (or a live pid survived a `not-running` probe); nothing was attempted
 *   and the detail carries `atuin` CLI instructions.
 * - `failed` — the call errored before the tombstone committed (bad id,
 *   store/crypto failure, or a daemon `DeleteHistory` RPC error); nothing
 *   durable was written locally.
 */
export type HistoryDeleteOutcome =
  | { status: "deleted" }
  | { status: "tombstoned"; detail: string }
  | { status: "unavailable"; detail: string }
  | { status: "blocked"; detail: string }
  | { status: "failed"; detail: string };

export type HistoryDeleterStatus = "ready" | "disabled";

export interface HistoryDeleter {
  readonly status: HistoryDeleterStatus;
  /** Why deletion is disabled; `undefined` when `status` is "ready". */
  readonly detail?: string;
  /**
   * Delete the execution row with this history id (simple or hyphenated
   * UUID). Async because the daemon-coexistence gate may probe IPC and a
   * verified daemon takes the delete over `DeleteHistory` (issue #68);
   * stores are otherwise opened lazily on the first call.
   */
  deleteEntry(historyId: string): Promise<HistoryDeleteOutcome>;
  /** Release meta/record/history-store handles; safe to call repeatedly. */
  close(): void;
}

export interface CreateHistoryDeleterInput {
  deps: HistoryDeleteDeps;
}

interface DeleterConfig {
  dataDir: string;
  configFile: string;
  keyPath: string;
  metaDbPath: string;
  dbPath: string;
  recordStorePath: string;
  daemonEnabled: boolean;
  daemonPidfilePath: string;
}

const MAX_IDX_ATTEMPTS = 100;

function nonempty(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

function uuidSimple(value: string): string {
  return value.replaceAll("-", "").toLowerCase();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class DeleteError extends Error {}

/**
 * Create the session-scoped deleter. Resolution mirrors
 * `createHistoryRecorder`: cheap gates (config paths, meta.db session, key
 * decode) run eagerly; stores, the host id, and the one-time backup resolve
 * lazily on the first delete so merely opening the picker never mutates the
 * data dir.
 */
export function createHistoryDeleter(
  input: CreateHistoryDeleterInput,
): HistoryDeleter {
  const { deps } = input;

  const disabled = (detail: string): HistoryDeleter => makeDisabled(detail);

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
    );
  }
  if (config.dbPath.kind !== "file" || config.recordStorePath.kind !== "file") {
    return disabled(
      `db_path/record_store_path resolve to non-file locations (${config.dbPath.kind}/${config.recordStorePath.kind})`,
    );
  }

  const resolved: DeleterConfig = {
    dataDir: config.dataDir,
    configFile: location.configFile,
    keyPath: config.keyPath,
    metaDbPath: config.metaDbPath,
    dbPath: config.dbPath.path,
    recordStorePath: config.recordStorePath.path,
    daemonEnabled: config.daemonEnabled,
    daemonPidfilePath: config.daemonPidfilePath,
  };

  // -- meta.db: must exist, be pinned-compatible, and hold a session ---------
  if (!deps.exists(resolved.metaDbPath)) {
    return disabled("meta.db does not exist (not logged in)");
  }

  let metaDb: MetaDb;
  try {
    metaDb = openMetaStore(resolved.metaDbPath, {
      exists: deps.exists,
      mkdir: deps.mkdir,
      openDatabase: deps.openDatabase,
    });
  } catch (error) {
    return disabled(`meta.db could not be opened: ${errorMessage(error)}`);
  }

  const loggedIn =
    nonempty(metaDb.get(META_KEY_SESSION)) ||
    nonempty(metaDb.get(META_KEY_HUB_SESSION));
  if (!loggedIn) {
    metaDb.close();
    return disabled("no Atuin session in meta.db (not logged in)");
  }

  // -- encryption key: load only, never generate -----------------------------
  let key: AtuinKey;
  if (!deps.exists(resolved.keyPath)) {
    metaDb.close();
    return disabled(
      `no encryption key at ${resolved.keyPath} (deletion requires login)`,
    );
  }
  const keyText = deps.readText(resolved.keyPath);
  if (keyText === undefined) {
    metaDb.close();
    return disabled(`encryption key at ${resolved.keyPath} could not be read`);
  }
  try {
    key = AtuinKey.decode(keyText);
  } catch (error) {
    metaDb.close();
    return disabled(
      `encryption key at ${resolved.keyPath} cannot be decoded: ${errorMessage(error)}`,
    );
  }

  // -- pending materialization worklist (shared with the recorder) -----------
  const pending = new PendingHistoryRecords(metaDb, (message) =>
    deps.notify(`${EXTENSION_NAME}: ${message}`, "warning"),
  );

  // -- lazy per-session state -------------------------------------------------
  let closed = false;
  let recordsStore: RecordsStore | undefined;
  let historyStore: HistoryWriteStore | undefined;
  let backupDone = false;
  let hostId: string | undefined;

  const storeDeps = {
    exists: deps.exists,
    mkdir: deps.mkdir,
    openDatabase: deps.openDatabase,
  };

  /**
   * Pidfile-liveness half of the daemon gate. Used both when no IPC probe
   * is configured and to break the tie after a `not-running` probe: a live
   * pid means *something* is there that IPC could not confirm, which stays
   * fail-closed. Returns the block reason, or `undefined` when the pidfile
   * proves no daemon is running.
   */
  function pidfileBlockReason(): string | undefined {
    const pidfilePath = resolved.daemonPidfilePath;
    if (!deps.exists(pidfilePath)) {
      // No pidfile: nothing verifiably running (upstream inspect calls this
      // "not-running" too).
      return undefined;
    }
    const text = deps.readText(pidfilePath);
    if (text === undefined) {
      return "daemon is enabled but its pidfile could not be read — cannot verify it is not running";
    }
    const info = parsePidfile(text);
    if (info === undefined) {
      return "daemon is enabled but its pidfile is not parseable — cannot verify it is not running";
    }
    let alive: boolean;
    try {
      alive = deps.pidAlive(info.pid);
    } catch {
      return `daemon pid ${info.pid} liveness could not be verified`;
    }
    if (!alive) return undefined;
    return (
      `Atuin daemon (pid ${info.pid}) is running but did not answer daemon IPC ` +
      daemonBlockedInstructions("atuin history delete")
    );
  }

  /**
   * Resolve how this delete must reach the history store (issue #68).
   * Upstream `delete_history_entries` routes through daemon IPC whenever
   * `[daemon] enabled` is set; with a verified session we do the same via
   * `DeleteHistory`, and when the daemon cannot be verified we fail closed
   * rather than race the daemon's own store writes.
   */
  async function resolveDaemonRoute(): Promise<DaemonRoute> {
    if (!resolved.daemonEnabled) return { kind: "direct" };
    if (deps.probeDaemon === undefined) {
      const reason = pidfileBlockReason();
      return reason === undefined
        ? { kind: "direct" }
        : { kind: "blocked", detail: reason };
    }
    const probe = await safeDaemonProbe(deps.probeDaemon);
    switch (probe.kind) {
      case "verified":
        return { kind: "daemon", session: probe.session };
      case "not-running": {
        // IPC found nothing listening; a live pidfile pid can still be a
        // daemon that lost its socket, so the pidfile tiebreak stays
        // fail-closed.
        const reason = pidfileBlockReason();
        return reason === undefined
          ? { kind: "direct" }
          : { kind: "blocked", detail: reason };
      }
      default:
        return {
          kind: "blocked",
          detail:
            `daemon is enabled but its state could not be verified ` +
            `(${probe.kind}: ${probe.detail}); ` +
            daemonBlockedInstructions("atuin history delete"),
        };
    }
  }

  function ensureRecordsStore(): RecordsStore {
    if (recordsStore === undefined) {
      // The tracking wrapper adds every appended history-tag record id to
      // the pending worklist before the store write commits.
      recordsStore = createPendingTrackingStore(
        openRecordsStore(resolved.recordStorePath, storeDeps),
        pending,
      );
    }
    return recordsStore;
  }

  function ensureHistoryStore(): HistoryWriteStore {
    if (historyStore === undefined) {
      historyStore = openHistoryWriteStore(resolved.dbPath, storeDeps);
    }
    return historyStore;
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

  /**
   * `meta.db` `host_id`, generated once like upstream `MetaStore::host_id`
   * and the recorder: stored simple (hyphen-less), asserted hyphenated.
   */
  function hostIdHyphenated(): string {
    if (hostId !== undefined) return hostId;
    const raw = metaDb.get("host_id");
    if (raw !== undefined) {
      const parsed = uuidHyphenated(raw);
      if (parsed === undefined) {
        throw new DeleteError(
          `meta.db host_id is not a valid UUID: ${raw.slice(0, 8)}…`,
        );
      }
      hostId = parsed;
      return hostId;
    }
    const generated = uuidHyphenated(deps.generateId());
    if (generated === undefined) {
      throw new DeleteError("generated host id is not a valid UUID");
    }
    metaDb.set("host_id", uuidSimple(generated));
    hostId = generated;
    return hostId;
  }

  /** Encrypt + append the tombstone to `records.db` with idx retry. */
  function appendTombstone(historyIdSimple: string): string {
    const records = ensureRecordsStore();
    const host = hostIdHyphenated();
    const timestampNs = deps.nowNs();
    const payload = serializeHistoryDeleteRecord(historyIdSimple);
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
    throw new DeleteError(
      `could not claim a records.db series index after ${MAX_IDX_ATTEMPTS} attempts`,
    );
  }

  async function deleteEntry(historyId: string): Promise<HistoryDeleteOutcome> {
    if (closed) {
      return { status: "failed", detail: "history deleter is closed" };
    }
    const parsed = uuidHyphenated(historyId);
    if (parsed === undefined) {
      return {
        status: "failed",
        detail: `not a valid history id: ${JSON.stringify(historyId.slice(0, 64))}`,
      };
    }

    // Daemon routing (issue #68): a verified daemon owns the mutation and
    // takes it over `DeleteHistory`; unverifiable daemon state fails closed
    // before any local store is touched.
    const route = await resolveDaemonRoute();
    if (route.kind === "blocked") {
      return { status: "blocked", detail: route.detail };
    }
    if (route.kind === "daemon") {
      try {
        await route.session.deleteHistory([parsed]);
        return { status: "deleted" };
      } catch (error) {
        return {
          status: "failed",
          detail: `daemon history delete failed: ${errorMessage(error)}`,
        };
      } finally {
        route.session.close();
      }
    }

    const simpleId = uuidSimple(parsed);
    let recordId: string;
    try {
      // First mutating write for this data dir: back up pre-existing state
      // before creating stores, writing host_id, or appending rows.
      ensureBackup();
      // Record-first: the encrypted tombstone is authoritative; the
      // plaintext removal is its materialization. The pending-tracking
      // store has already added `recordId` to the worklist.
      recordId = appendTombstone(simpleId);
    } catch (error) {
      return { status: "failed", detail: errorMessage(error) };
    }

    try {
      ensureHistoryStore().deleteRows([simpleId]);
      // Plaintext confirmed — the tombstone no longer needs reconciliation.
      pending.remove([recordId]);
      return { status: "deleted" };
    } catch (error) {
      // The tombstone stays pending: the next reconcilePending pass removes
      // the plaintext row. Report the durable half honestly.
      return {
        status: "tombstoned",
        detail: `tombstone recorded; plaintext removal deferred to reconciliation (${errorMessage(error)})`,
      };
    }
  }

  function close(): void {
    if (closed) return;
    closed = true;
    try {
      historyStore?.close();
    } catch {
      /* best effort */
    }
    try {
      recordsStore?.close();
    } catch {
      /* best effort */
    }
    historyStore = undefined;
    recordsStore = undefined;
    try {
      metaDb.close();
    } catch {
      /* best effort */
    }
  }

  return {
    status: "ready",
    deleteEntry,
    close,
  };
}

function makeDisabled(detail: string): HistoryDeleter {
  return {
    status: "disabled",
    detail,
    deleteEntry: async (historyId) => ({
      status: "unavailable",
      detail: `history deletion unavailable — ${detail} (id ${JSON.stringify(historyId.slice(0, 64))})`,
    }),
    close: () => undefined,
  };
}

// ---------------------------------------------------------------------------
// Production deps
// ---------------------------------------------------------------------------

/**
 * Real host dependencies for `createHistoryDeleter`. Every recorder dep is
 * reused (same env/home/cwd probes, backup, envelope defaults) plus the
 * pid-liveness probe and — unless overridden — the daemon IPC probe the
 * coexistence gate routes verified deletes through (issue #68).
 */
export function createNodeHistoryDeleteDeps(
  overrides: Partial<HistoryDeleteDeps> = {},
): HistoryDeleteDeps {
  const deps: HistoryDeleteDeps = {
    ...createNodeHistoryRecorderDeps(),
    pidAlive: defaultPidAlive,
    ...overrides,
  };
  deps.probeDaemon ??= createDaemonIpcProbe({
    env: deps.env,
    homeDir: deps.homeDir,
    cwd: deps.cwd,
    exists: deps.exists,
    readText: deps.readText,
    pidAlive: deps.pidAlive,
  });
  return deps;
}
