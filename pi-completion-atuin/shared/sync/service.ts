/**
 * Sync orchestration — the Pi-free service behind `/atuin:sync` and automatic
 * sync, mirroring upstream `Settings::should_sync` + `resolve_sync_auth` +
 * `Keyed::sync` + `save_sync_time` (`client-settings.rs`, `cli-sync.rs`,
 * `sync-cmd.rs` at 18.30.x) plus the spec's extension-owned pieces:
 *
 * - `[sync].mode` direction restrictions come from `SyncSession` itself;
 *   manual sync in `off` mode runs an upload-only session (the spec's
 *   deliberate divergence from upstream's `SyncError::Disabled`).
 * - `sync_frequency` gates automatic sync (`should_sync`); manual sync is
 *   immediate.
 * - A machine-wide lease file in the data dir serializes syncs across
 *   processes: automatic sync skips quietly while leased, manual reports
 *   in-progress.
 * - Downloaded history records are materialized into plaintext `history.db`
 *   (upstream `index_downloaded_records`/`build_all`), and the persisted
 *   pending worklist is reconciled so record-first writes survive crashes.
 * - `last_sync_time` is written to `meta.db` after every successful sync.
 *
 * Wrong-key, crypto, and consistency failures propagate as sync failures —
 * there is no silent fallback.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, hostname as osHostname, userInfo } from "node:os";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { AtuinKey } from "../crypto/key";
import {
  createDaemonIpcProbe,
  safeDaemonProbe,
  type DaemonProbe,
} from "../daemon/routing";
import {
  createHistoryMaterializer,
  createPendingTrackingStore,
  PendingHistoryRecords,
  type HistoryMaterializer,
  type MaterializeResult,
} from "../history/materialize";
import { openHistoryWriteStore } from "../history/writer";
import { openRecordsStore } from "../records/store";
import type { RecordsStore } from "../records/store";
import { inspectConfig } from "../state/config";
import { resolveAtuinConfigLocation } from "../state/inspect";
import type { SqliteDatabase } from "../state/meta";
import {
  lastSyncTimeMs,
  META_KEY_HUB_SESSION,
  META_KEY_HUB_USER_ID,
  META_KEY_SESSION,
  META_KEY_SYNC_TURNED_OFF,
  openMetaStore,
  saveSyncTime,
  type MetaDb,
} from "../state/meta";
import type { AtuinConfigInspection } from "../state/types";
import { createSyncClient, type SyncApiClient, type SyncFetch } from "./client";
import { parseSyncFrequencyMs } from "./duration";
import {
  acquireSyncLease,
  createNodeSyncLeaseDeps,
  syncLeasePath,
  type SyncLease,
  type SyncLeaseDeps,
} from "./lease";
import { createPackfileDownloadHooks } from "./packfile";
import { createPackfileUploadHooks } from "./packfile-upload";
import { createSyncSession, type SyncLog, type SyncMode } from "./session";
import { SyncError } from "./errors";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type SyncTrigger = "auto" | "manual";

export type SyncRunStatus = "synced" | "skipped" | "in-progress" | "failed";

export interface SyncRunResult {
  status: SyncRunStatus;
  /** Skip/failure reason — always secret-free. */
  reason?: string;
  /** Records uploaded by the sync (when it ran). */
  uploaded?: number;
  /** Records downloaded by the sync (when it ran). */
  downloaded?: number;
  /** History records materialized into plaintext (when it ran). */
  materialized?: number;
}

export interface SyncReconcileResult {
  applied: number;
  skipped: number;
}

export interface SyncService {
  /**
   * Automatic-sync tick: applies `should_sync` (auto_sync, mode != off,
   * logged in, frequency elapsed), then the lease, then syncs. Skips are
   * quiet — callers should not notify on `skipped`.
   */
  autoSyncTick(): Promise<SyncRunResult>;
  /**
   * Manual `/atuin:sync`: immediate sync honoring the configured direction
   * restrictions; `off` mode uploads new local records without downloading.
   */
  manualSync(): Promise<SyncRunResult>;
  /**
   * Startup reconciliation: materialize pending history records into
   * plaintext. Never throws — failures are logged and reported as zeroes.
   */
  reconcile(): Promise<SyncReconcileResult>;
  /** Release resources (no-op today; contexts are per-call). */
  close(): void;
}

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface SyncServiceDeps {
  env: Record<string, string | undefined>;
  homeDir?: string | undefined;
  cwd: string;
  hostname?: string | undefined;
  username?: string | undefined;
  exists(path: string): boolean;
  readText(path: string): string | undefined;
  mkdir(path: string): void;
  openDatabase(path: string): SqliteDatabase;
  /** Wall clock in epoch milliseconds (injectable for tests). */
  nowMs(): number;
  /** User-facing notify channel (secret-free messages only). */
  notify?(message: string, level: "info" | "warning" | "error"): void;
  /** Sync HTTP transport override (tests). */
  fetch?: SyncFetch;
  /** Lease filesystem/pid probes (tests). */
  leaseDeps?: Partial<SyncLeaseDeps>;
  /**
   * Daemon IPC probe for the post-sync index rebuild (issue #68). When
   * provided, a verified daemon receives `search.Search/RebuildIndex`
   * after downloads land; when absent a real probe is built from the
   * service's env/fs view.
   */
  probeDaemon?: DaemonProbe;
  log?: SyncLog;
}

// ---------------------------------------------------------------------------
// Context resolution
// ---------------------------------------------------------------------------

interface SyncContext {
  dataDir: string;
  config: AtuinConfigInspection;
  meta: MetaDb;
  records: RecordsStore;
  history: ReturnType<typeof openHistoryWriteStore>;
  pending: PendingHistoryRecords;
  materializer: HistoryMaterializer;
  key: AtuinKey;
  /** Configured `[sync] mode` (one of full/upload/download/off). */
  mode: SyncMode;
  /** Parsed `sync_frequency` in ms; `undefined` disables auto sync. */
  frequencyMs: number | undefined;
  close(): void;
}

type ContextResult =
  | { ok: true; ctx: SyncContext }
  | { ok: false; reason: string };

const SYNC_MODES = new Set<SyncMode>(["full", "upload", "download", "off"]);
const HUB_TOKEN_PREFIX = "atapi_";

function nonempty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== "" ? value : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Service factory
// ---------------------------------------------------------------------------

export function createSyncService(deps: SyncServiceDeps): SyncService {
  const storeDeps = {
    exists: deps.exists,
    mkdir: deps.mkdir,
    openDatabase: deps.openDatabase,
  };
  const leaseDeps: SyncLeaseDeps = createNodeSyncLeaseDeps(deps.leaseDeps);
  const probeDaemon =
    deps.probeDaemon ??
    createDaemonIpcProbe({
      env: deps.env,
      homeDir: deps.homeDir,
      cwd: deps.cwd,
      exists: deps.exists,
      readText: deps.readText,
    });

  /** In-process guard: one sync at a time per service instance. */
  let active = false;

  function log(
    level: "debug" | "info" | "warn" | "error",
    message: string,
  ): void {
    deps.log?.(level, message);
  }

  function materializeLog(message: string): void {
    log("warn", message);
  }

  /**
   * Ask a verified daemon to rebuild its search index after downloads
   * landed (issue #68). Mirrors upstream `daemon::rebuild_search_index`:
   * the RPC runs against the daemon's own history store, and every
   * failure — unverifiable daemon, RPC error — is a warning only because
   * the sync itself already succeeded (upstream's rebuild wait is
   * non-fatal too).
   */
  async function requestDaemonIndexRebuild(): Promise<void> {
    const probe = await safeDaemonProbe(probeDaemon);
    if (probe.kind !== "verified") {
      log(
        "debug",
        `daemon index rebuild skipped (${probe.kind}: ${probe.detail})`,
      );
      return;
    }
    try {
      await probe.session.rebuildIndex();
      log("info", "requested daemon search index rebuild after sync");
    } catch (error) {
      log("warn", `daemon index rebuild failed: ${errorMessage(error)}`);
    } finally {
      probe.session.close();
    }
  }

  /**
   * Resolve everything a sync needs. Opens `meta.db`, `records.db`, and
   * `history.db` fresh per call — sqlite handles are cheap and per-call
   * lifecycles keep auth/state reads live across login/logout.
   */
  function ensureContext(): ContextResult {
    const location = resolveAtuinConfigLocation({
      env: deps.env,
      homeDir: deps.homeDir,
      cwd: deps.cwd,
      exists: deps.exists,
    });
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
      return { ok: false, reason: "no Atuin data directory could be resolved" };
    }
    if (
      config.dbPath.kind !== "file" ||
      config.recordStorePath.kind !== "file"
    ) {
      return {
        ok: false,
        reason:
          "db_path/record_store_path resolve to non-file locations; sync requires file stores",
      };
    }

    const mode = config.syncMode as SyncMode;
    if (!SYNC_MODES.has(mode)) {
      return {
        ok: false,
        reason: `sync mode "${config.syncMode}" is not full|upload|download|off`,
      };
    }

    // -- meta.db: must exist and hold a session -----------------------------
    if (!deps.exists(config.metaDbPath)) {
      return { ok: false, reason: "meta.db does not exist (not logged in)" };
    }
    let meta: MetaDb;
    try {
      meta = openMetaStore(config.metaDbPath, storeDeps);
    } catch (error) {
      return {
        ok: false,
        reason: `meta.db could not be opened: ${errorMessage(error)}`,
      };
    }

    const loggedIn =
      nonempty(meta.get(META_KEY_SESSION)) !== undefined ||
      nonempty(meta.get(META_KEY_HUB_SESSION)) !== undefined;
    if (!loggedIn) {
      meta.close();
      return {
        ok: false,
        reason: "no Atuin session in meta.db (not logged in)",
      };
    }

    // -- encryption key: load only, never generate (upstream try_load_from_path)
    if (!deps.exists(config.keyPath)) {
      meta.close();
      return {
        ok: false,
        reason: `no encryption key at ${config.keyPath} (sync requires login)`,
      };
    }
    const keyText = deps.readText(config.keyPath);
    if (keyText === undefined) {
      meta.close();
      return {
        ok: false,
        reason: `encryption key at ${config.keyPath} could not be read`,
      };
    }
    let key: AtuinKey;
    try {
      key = AtuinKey.decode(keyText);
    } catch (error) {
      meta.close();
      return {
        ok: false,
        reason: `encryption key at ${config.keyPath} cannot be decoded: ${errorMessage(error)}`,
      };
    }

    // -- stores ---------------------------------------------------------------
    let records: RecordsStore;
    let history: ReturnType<typeof openHistoryWriteStore>;
    try {
      records = openRecordsStore(config.recordStorePath.path, storeDeps);
      try {
        history = openHistoryWriteStore(config.dbPath.path, storeDeps);
      } catch (error) {
        records.close();
        throw error;
      }
    } catch (error) {
      meta.close();
      return {
        ok: false,
        reason: `local stores could not be opened: ${errorMessage(error)}`,
      };
    }

    const pending = new PendingHistoryRecords(meta, materializeLog);
    const materializer = createHistoryMaterializer({
      records,
      history,
      pending,
      key,
      log: materializeLog,
    });

    return {
      ok: true,
      ctx: {
        dataDir: config.dataDir,
        config,
        meta,
        records,
        history,
        pending,
        materializer,
        key,
        mode,
        frequencyMs: parseSyncFrequencyMs(config.syncFrequency),
        close() {
          try {
            records.close();
          } finally {
            try {
              history.close();
            } finally {
              meta.close();
            }
          }
        },
      },
    };
  }

  // -------------------------------------------------------------------------
  // should_sync (upstream Settings::should_sync)
  // -------------------------------------------------------------------------

  function shouldSync(ctx: SyncContext): boolean {
    if (!ctx.config.autoSync || ctx.mode === "off") return false;
    if (ctx.frequencyMs === undefined) return false;
    const loggedIn =
      nonempty(ctx.meta.get(META_KEY_SESSION)) !== undefined ||
      nonempty(ctx.meta.get(META_KEY_HUB_SESSION)) !== undefined;
    if (!loggedIn) return false;
    const elapsed = deps.nowMs() - lastSyncTimeMs(ctx.meta);
    return elapsed >= ctx.frequencyMs;
  }

  // -------------------------------------------------------------------------
  // resolve_sync_auth (upstream Settings::resolve_sync_auth)
  // -------------------------------------------------------------------------

  type SyncAuthResolution =
    | { ok: true; scheme: "Bearer" | "Token"; token: string }
    | { ok: false; reason: string };

  function resolveSyncAuth(ctx: SyncContext): SyncAuthResolution {
    const { meta, config } = ctx;
    const notLoggedIn = (reason: string): SyncAuthResolution => ({
      ok: false,
      reason,
    });

    if (config.protocol === "unknown") {
      return notLoggedIn(
        "sync_protocol could not be determined; set sync_protocol to auto|hub|legacy",
      );
    }

    if (config.protocol !== "hub") {
      // Self-hosted / legacy server: `Authorization: Token <session>`.
      const token = nonempty(meta.get(META_KEY_SESSION));
      if (token !== undefined) return { ok: true, scheme: "Token", token };
      return notLoggedIn(
        "not logged in — run /atuin:login to authenticate with the sync server",
      );
    }

    // Hub: a valid `atapi_` hub token gets Bearer auth.
    const hubToken = nonempty(meta.get(META_KEY_HUB_SESSION));
    if (hubToken !== undefined && hubToken.startsWith(HUB_TOKEN_PREFIX)) {
      return { ok: true, scheme: "Bearer", token: hubToken };
    }

    if (hubToken !== undefined) {
      // Mis-stored CLI token in the hub slot (upstream cleanup): move it to
      // the session slot when empty — `save_session` semantics — then clear
      // the hub slot either way.
      if (meta.get(META_KEY_SESSION) === undefined) {
        meta.transaction(() => {
          meta.set(META_KEY_SESSION, hubToken);
          meta.del(META_KEY_SYNC_TURNED_OFF);
        });
      }
      meta.del(META_KEY_HUB_SESSION);
      meta.del(META_KEY_HUB_USER_ID);
    }

    // No valid Hub token — a CLI session token still syncs (Token scheme).
    const sessionToken = nonempty(meta.get(META_KEY_SESSION));
    if (sessionToken !== undefined) {
      return { ok: true, scheme: "Token", token: sessionToken };
    }
    return notLoggedIn(
      "not logged in — run /atuin:login or /atuin:register to authenticate",
    );
  }

  // -------------------------------------------------------------------------
  // Sync run
  // -------------------------------------------------------------------------

  function skipped(reason: string): SyncRunResult {
    return { status: "skipped", reason };
  }

  function failed(reason: string): SyncRunResult {
    return { status: "failed", reason };
  }

  async function doSync(
    ctx: SyncContext,
    trigger: SyncTrigger,
  ): Promise<SyncRunResult> {
    const auth = resolveSyncAuth(ctx);
    if (!auth.ok) {
      return trigger === "manual" ? failed(auth.reason) : skipped(auth.reason);
    }
    if (!ctx.config.syncAddressValid) {
      const reason = `sync_address "${ctx.config.syncAddress}" is not a valid URL`;
      return trigger === "manual" ? failed(reason) : skipped(reason);
    }

    const client: SyncApiClient = createSyncClient({
      syncAddress: ctx.config.syncAddress,
      auth: { scheme: auth.scheme, token: auth.token },
      // User-configured `extra_headers` (upstream `settings.extra_headers`);
      // the client applies its same-origin redirect policy when non-empty.
      // Values are secrets — never logged or rendered.
      extraHeaders: ctx.config.extraHeaders,
      ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
    });

    // Spec divergence from upstream `atuin sync`: manual sync in `off` mode
    // still uploads new local records — run an upload-only session.
    const sessionMode: SyncMode =
      trigger === "manual" && ctx.mode === "off" ? "upload" : ctx.mode;

    // Track downloaded history records for materialization; every other tag
    // syncs opaquely through the same session. The packfile hooks expand
    // remote manifests into their covered history records (#65) and pack
    // local manifests' covered records into uploaded blobs (#66), storing
    // through the same pending-tracking wrapper so expanded ids reconcile
    // like loose downloads.
    const sessionStore = createPendingTrackingStore(ctx.records, ctx.pending);
    const session = createSyncSession({
      client,
      store: sessionStore,
      mode: sessionMode,
      packfiles: {
        ...createPackfileDownloadHooks({
          client,
          store: sessionStore,
          ...(deps.log !== undefined ? { log: deps.log } : {}),
        }),
        ...createPackfileUploadHooks({ client, store: sessionStore }),
      },
      ...(deps.log !== undefined ? { log: deps.log } : {}),
    });

    let result;
    try {
      result = await session.keyed(ctx.key).sync();
    } catch (error) {
      if (error instanceof SyncError) {
        log("warn", `sync failed (${error.kind}): ${error.message}`);
        return failed(`${error.kind}: ${error.message}`);
      }
      log("warn", `sync failed: ${errorMessage(error)}`);
      return failed(errorMessage(error));
    }

    // Materialize downloaded history records (upstream build_all over the
    // downloaded ids), then reconcile anything still pending. Upstream
    // treats build failures as warnings — the sync itself succeeded.
    let materialized = 0;
    try {
      const applied = await ctx.materializer.materializeIds(result.downloaded);
      materialized += applied.applied;
      const reconciled = await ctx.materializer.reconcilePending();
      materialized += reconciled.applied;
    } catch (error) {
      log("warn", `post-sync materialization failed: ${errorMessage(error)}`);
    }

    // Upstream `build()` rebuilds the daemon search index once downloaded
    // records land; route the same `RebuildIndex` RPC through a verified
    // daemon (issue #68). Skipped entirely when the daemon is disabled or
    // nothing downloaded — and never fatal to the sync.
    if (ctx.config.daemonEnabled && result.downloaded.length > 0) {
      await requestDaemonIndexRebuild();
    }

    saveSyncTime(ctx.meta, new Date(deps.nowMs()));
    log(
      "info",
      `sync complete: uploaded=${result.uploaded} downloaded=${result.downloaded.length}`,
    );
    return {
      status: "synced",
      uploaded: result.uploaded,
      downloaded: result.downloaded.length,
      materialized,
    };
  }

  async function runSync(trigger: SyncTrigger): Promise<SyncRunResult> {
    if (active) {
      // In-process concurrency: manual reports in-progress, auto skips.
      return trigger === "manual"
        ? { status: "in-progress" }
        : skipped("sync already in progress");
    }
    active = true;
    let ctx: SyncContext | undefined;
    let lease: SyncLease | undefined;
    try {
      const resolved = ensureContext();
      if (!resolved.ok) {
        return trigger === "manual"
          ? failed(resolved.reason)
          : skipped(resolved.reason);
      }
      ctx = resolved.ctx;

      if (trigger === "auto" && !shouldSync(ctx)) {
        return skipped("sync not due");
      }

      lease = acquireSyncLease(syncLeasePath(ctx.dataDir), leaseDeps);
      if (lease === undefined) {
        return trigger === "manual"
          ? { status: "in-progress" }
          : skipped("sync lease held by another process");
      }

      return await doSync(ctx, trigger);
    } catch (error) {
      log("error", `sync orchestration failed: ${errorMessage(error)}`);
      return failed(errorMessage(error));
    } finally {
      lease?.release();
      ctx?.close();
      active = false;
    }
  }

  return {
    autoSyncTick: () => runSync("auto"),
    manualSync: () => runSync("manual"),

    async reconcile() {
      const resolved = ensureContext();
      if (!resolved.ok) return { applied: 0, skipped: 0 };
      const ctx = resolved.ctx;
      try {
        const result: MaterializeResult =
          await ctx.materializer.reconcilePending();
        return { applied: result.applied, skipped: result.skipped };
      } catch (error) {
        log("warn", `startup reconciliation failed: ${errorMessage(error)}`);
        return { applied: 0, skipped: 0 };
      } finally {
        ctx.close();
      }
    },

    close() {
      // Per-call contexts are closed by runSync/reconcile; nothing persists.
    },
  };
}

// ---------------------------------------------------------------------------
// Production deps
// ---------------------------------------------------------------------------

/** Real host dependencies for `createSyncService`. */
export function createNodeSyncServiceDeps(
  overrides?: Partial<SyncServiceDeps>,
): SyncServiceDeps {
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
    hostname: safeHostname(),
    username: safeUsername(),
    exists: (path) => existsSync(path),
    readText: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return undefined;
      }
    },
    mkdir: (path) => {
      mkdirSync(path, { recursive: true });
    },
    openDatabase: (path) => {
      const db = new DatabaseSync(path, { readBigInts: true });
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
    },
    nowMs: () => Date.now(),
    ...overrides,
  };
}

function safeHostname(): string | undefined {
  try {
    return osHostname();
  } catch {
    return undefined;
  }
}

function safeUsername(): string | undefined {
  try {
    return userInfo().username;
  } catch {
    return undefined;
  }
}
