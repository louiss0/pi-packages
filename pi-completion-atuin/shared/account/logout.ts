/**
 * Destructive local logout for `/atuin:logout`, per the spec's storage
 * section: "Logout deletes sessions and the encryption key without
 * confirmation, deletes plaintext materialized history rows, and preserves
 * encrypted records."
 *
 * This intentionally goes beyond upstream `atuin logout` (which only drops
 * meta.db session keys): the extension treats logout as the privacy reset —
 *
 * - `meta.db` session keys (`session`, `hub_session`, `hub_user_id`) are
 *   deleted; non-auth keys (`host_id`, `sync_turned_off`, …) are preserved,
 *   matching upstream `delete_session` + `delete_hub_session`.
 * - The key file is deleted. `ATUIN_ENCRYPTION_KEY` cannot be unset
 *   process-wide, so its presence is reported as a warning instead.
 * - Every plaintext row in `history.db` is deleted — the materialized
 *   projection is regenerable from `records.db`, which is left untouched.
 * - `records.db` (encrypted) is never opened for writing and never modified.
 *
 * Fail-closed rules mirror the rest of the package: a verified enabled or
 * unverifiable running daemon aborts before any mutation (daemon IPC/CLI
 * routing is a later ticket), and any existing store that must be mutated
 * but fails pinned-schema verification aborts the whole logout rather than
 * producing a partial, misreported state.
 */

import { PendingHistoryRecords } from "../history/materialize";
import { AtuinAccountError, accountError } from "./errors";
import {
  deleteSessions,
  META_KEY_HUB_SESSION,
  META_KEY_HUB_USER_ID,
  META_KEY_SESSION,
  openMetaStore,
  type MetaDb,
  type SqliteDatabase,
} from "../state/meta";
import { verifyPinnedSchema, type SqliteReader } from "../state/store";
import type { AtuinStateSnapshot } from "../state/types";

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface AtuinLogoutDeps {
  env: Record<string, string | undefined>;
  exists(path: string): boolean;
  /** Create a directory recursively (meta.db bootstrap). */
  mkdir(path: string): void;
  /** Read-write SQLite open; used for meta.db and history.db deletes. */
  openDatabase(path: string): SqliteDatabase;
  /** Delete a file; throws on failure. */
  removeFile(path: string): void;
  notify(message: string, level: "info" | "warning" | "error"): void;
  /** Re-inspect Atuin state. */
  inspectState(): AtuinStateSnapshot;
}

export interface AtuinLogoutResult {
  /** Session meta keys were present and have been removed. */
  sessionsRemoved: boolean;
  /** A key file existed and has been deleted. */
  keyRemoved: boolean;
  /** `ATUIN_ENCRYPTION_KEY` is still set — it keeps supplying a key. */
  encryptionKeyEnvStillSet: boolean;
  /** Plaintext `history` rows deleted (0 when there was nothing to delete). */
  historyRowsDeleted: number;
  /** Non-fatal observations (non-file history location, …). */
  notes: string[];
}

const AUTH_META_KEYS = [
  META_KEY_SESSION,
  META_KEY_HUB_SESSION,
  META_KEY_HUB_USER_ID,
] as const;

function daemonGuard(
  deps: AtuinLogoutDeps,
  snapshot: AtuinStateSnapshot,
): void {
  const daemon = snapshot.daemon;
  if (daemon.enabled && daemon.state !== "not-running") {
    throw accountError(
      "account.daemon-active",
      daemon.state === "running"
        ? "the Atuin daemon is enabled and appears to be running; logout must go through the atuin CLI while it runs (daemon control arrives in a later release)"
        : "the Atuin daemon is enabled but its state could not be verified; refusing to change key/session state directly",
    );
  }
  if (daemon.enabled) {
    deps.notify(
      "Atuin daemon is enabled but not running; it will observe the cleared state on its next start",
      "info",
    );
  }
}

/**
 * Open `meta.db` when present, verifying the pinned schema. Returns
 * `undefined` when the store does not exist (nothing to delete).
 */
function openMetaForLogout(
  deps: AtuinLogoutDeps,
  metaDbPath: string,
): MetaDb | undefined {
  if (!deps.exists(metaDbPath)) return undefined;
  try {
    return openMetaStore(metaDbPath, {
      exists: deps.exists,
      mkdir: deps.mkdir,
      openDatabase: deps.openDatabase,
    });
  } catch (error) {
    throw accountError(
      "account.meta",
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
}

/**
 * Open `history.db` read-write when present and verify the pinned schema —
 * the same fail-closed rule the history store applies to reads. Returns
 * `undefined` when the file does not exist.
 */
function openHistoryForLogout(
  deps: AtuinLogoutDeps,
  path: string,
): SqliteDatabase {
  let db: SqliteDatabase;
  try {
    db = deps.openDatabase(path);
  } catch (error) {
    throw accountError(
      "account.local-state",
      `could not open history.db at ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      error,
    );
  }
  const reader: SqliteReader = {
    all: (sql) => db.prepare(sql).all(),
    // The borrowed handle stays open — `db` is returned to the caller.
    close: () => {
      /* intentionally empty */
    },
  };
  const verdict = verifyPinnedSchema("history", reader);
  if (verdict.state !== "compatible") {
    db.close();
    throw accountError(
      "account.local-state",
      `history.db at ${path} is not verifiably the pinned Atuin 18.30.x schema (${verdict.state}${
        verdict.detail !== undefined ? `: ${verdict.detail}` : ""
      }) — refusing to delete plaintext history rows`,
    );
  }
  return db;
}

function countHistoryRows(db: SqliteDatabase): number {
  const rows = db.prepare("SELECT COUNT(*) AS n FROM history").all();
  const value = rows[0]?.["n"];
  const n = typeof value === "bigint" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : 0;
}

/**
 * Run the destructive logout. Throws `AtuinAccountError` on daemon or
 * schema-verification failure before any mutation; otherwise performs all
 * deletions and returns a secret-free summary.
 */
export async function runAtuinLogout(
  deps: AtuinLogoutDeps,
): Promise<AtuinLogoutResult> {
  const snapshot = deps.inspectState();
  daemonGuard(deps, snapshot);

  const cfg = snapshot.config;
  const notes: string[] = [];

  // -- Preflight: open and verify every store we will mutate ----------------
  // Nothing below this point runs unless every required store verified, so
  // a schema failure can never produce a half-finished logout.
  let meta: MetaDb | undefined;
  let historyDb: SqliteDatabase | undefined;
  try {
    meta = openMetaForLogout(deps, cfg.metaDbPath);

    const historyLocation = cfg.dbPath;
    if (historyLocation.kind === "file") {
      if (deps.exists(historyLocation.path)) {
        historyDb = openHistoryForLogout(deps, historyLocation.path);
      }
    } else {
      notes.push(
        `history store is ${historyLocation.kind}-located; no local plaintext rows to delete`,
      );
    }

    // -- Mutations -----------------------------------------------------------
    let sessionsRemoved = false;
    if (meta !== undefined) {
      const store = meta;
      sessionsRemoved = AUTH_META_KEYS.some(
        (key) => store.get(key) !== undefined,
      );
      // Idempotent upstream-equivalent delete; runs even when no session
      // keys were present so stray auth material cannot survive.
      deleteSessions(meta);
    }

    let keyRemoved = false;
    if (deps.exists(cfg.keyPath)) {
      try {
        deps.removeFile(cfg.keyPath);
        keyRemoved = true;
      } catch (error) {
        throw accountError(
          "account.local-state",
          `could not delete key file at ${cfg.keyPath}: ${
            error instanceof Error ? error.message : String(error)
          }`,
          error,
        );
      }
    }

    let historyRowsDeleted = 0;
    if (historyDb !== undefined) {
      const before = countHistoryRows(historyDb);
      try {
        historyDb.prepare("DELETE FROM history").run();
      } catch (error) {
        throw accountError(
          "account.local-state",
          `could not delete plaintext history rows: ${
            error instanceof Error ? error.message : String(error)
          }`,
          error,
        );
      }
      historyRowsDeleted = before;
    }

    // The plaintext projection was just reset — drop the pending
    // materialization worklist too so reconciliation cannot resurrect rows
    // logout removed. Encrypted records remain authoritative.
    if (meta !== undefined) {
      new PendingHistoryRecords(meta).clear();
    }

    const encryptionKeyEnvStillSet =
      deps.env["ATUIN_ENCRYPTION_KEY"] !== undefined &&
      deps.env["ATUIN_ENCRYPTION_KEY"] !== "";

    if (encryptionKeyEnvStillSet) {
      deps.notify(
        "ATUIN_ENCRYPTION_KEY is still set; the environment continues to supply an encryption key",
        "warning",
      );
    }

    const parts: string[] = [];
    parts.push(
      sessionsRemoved
        ? "removed the stored session"
        : "no stored session was present",
    );
    parts.push(
      keyRemoved
        ? "deleted the encryption key file"
        : "no key file was present",
    );
    parts.push(
      historyRowsDeleted > 0
        ? `deleted ${historyRowsDeleted} plaintext history row${
            historyRowsDeleted === 1 ? "" : "s"
          }`
        : "no plaintext history rows were present",
    );
    parts.push("encrypted records were preserved");
    deps.notify(`Atuin logout: ${parts.join("; ")}`, "info");

    return {
      sessionsRemoved,
      keyRemoved,
      encryptionKeyEnvStillSet,
      historyRowsDeleted,
      notes,
    };
  } catch (error) {
    if (error instanceof AtuinAccountError) throw error;
    throw accountError(
      "account.local-state",
      error instanceof Error ? error.message : String(error),
      error,
    );
  } finally {
    try {
      meta?.close();
    } catch {
      // Best-effort close; the operation result already decided.
    }
    try {
      historyDb?.close();
    } catch {
      // Best-effort close.
    }
  }
}
