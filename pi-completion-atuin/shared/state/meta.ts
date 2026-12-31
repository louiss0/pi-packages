/**
 * Read-write access to Atuin's `meta.db` key/value store, mirroring
 * `crates/atuin-client/src/meta.rs` at the pinned 18.30.x boundary.
 *
 * The store is a single `meta(key, value, updated_at)` table created by one
 * pinned sqlx migration. `openMetaStore` verifies an existing file against
 * the pinned schema and refuses to write to anything else; a missing file is
 * created and migrated exactly once.
 *
 * Session helpers reproduce `save_session` / `delete_session` /
 * `delete_hub_session` semantics, including the `sync_turned_off` flag that
 * records whether the user disabled sync. `snapshotAuthState` +
 * `restoreAuthState` implement the rollback the login flow needs when key
 * verification fails or the user cancels.
 */

import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { PINNED_SCHEMA, type PinnedMigration } from "./schema";
import { verifyPinnedSchema, type SqliteReader } from "./store";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type MetaStoreErrorCode =
  | "meta.incompatible"
  | "meta.unreadable"
  | "meta.io";

export class MetaStoreError extends Error {
  readonly code: MetaStoreErrorCode;

  constructor(code: MetaStoreErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = "MetaStoreError";
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

// ---------------------------------------------------------------------------
// SQLite surface
// ---------------------------------------------------------------------------

/** Minimal read-write SQLite surface the meta store needs. */
export interface SqliteStatement {
  run(...params: unknown[]): unknown;
  all(...params: unknown[]): Record<string, unknown>[];
  get?(...params: unknown[]): Record<string, unknown> | undefined;
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

export interface MetaStoreDeps {
  exists(path: string): boolean;
  /** Create `path`'s parent directory (recursive). */
  mkdir(path: string): void;
  /** Open `path` read-write, creating the file when missing. */
  openDatabase(path: string): SqliteDatabase;
}

// ---------------------------------------------------------------------------
// MetaDb handle
// ---------------------------------------------------------------------------

export interface MetaDb {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  del(key: string): void;
  /** Run `fn` inside a transaction; rolls back on throw. */
  transaction<T>(fn: () => T): T;
  close(): void;
}

const MIGRATIONS_DDL = `CREATE TABLE IF NOT EXISTS _sqlx_migrations (
  version BIGINT PRIMARY KEY,
  description TEXT NOT NULL,
  installed_on TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  success BOOLEAN NOT NULL,
  checksum BLOB NOT NULL,
  execution_time BIGINT NOT NULL
)`;

// Exact DDL from crates/atuin-client/meta-migrations/20260203030924_*.sql.
const META_TABLE_SQL = `create table if not exists meta (
    key text not null primary key,
    value text not null,
    updated_at integer not null default (strftime('%s', 'now'))
)`;

const META_MIGRATION = PINNED_SCHEMA.meta.migrations[0];
if (META_MIGRATION === undefined) {
  throw new Error("pinned meta schema has no migrations");
}
const META_MIGRATION_ROW: PinnedMigration = META_MIGRATION;

/**
 * Open `path` as the meta store, creating and migrating it when missing.
 * Throws `MetaStoreError` when an existing file does not match the pinned
 * 18.30.x schema — writes to an unknown schema fail closed.
 */
export function openMetaStore(path: string, deps: MetaStoreDeps): MetaDb {
  let db: SqliteDatabase;
  try {
    if (!deps.exists(path)) {
      deps.mkdir(dirname(path));
      db = deps.openDatabase(path);
      ensureMetaSchema(db);
    } else {
      db = deps.openDatabase(path);
      const reader: SqliteReader = {
        all: (sql) => db.prepare(sql).all(),
        // The borrowed handle stays open — `db` is returned to the caller.
        close: () => {
          /* intentionally empty */
        },
      };
      const verdict = verifyPinnedSchema("meta", reader);
      if (verdict.state !== "compatible") {
        db.close();
        const code: MetaStoreErrorCode =
          verdict.state === "incompatible"
            ? "meta.incompatible"
            : "meta.unreadable";
        throw new MetaStoreError(
          code,
          `meta.db at ${path} is not verifiably the pinned Atuin 18.30.x schema (${verdict.state}${
            verdict.detail !== undefined ? `: ${verdict.detail}` : ""
          }) — refusing to write session state`,
        );
      }
    }
  } catch (error) {
    if (error instanceof MetaStoreError) throw error;
    throw new MetaStoreError(
      "meta.io",
      `could not open meta.db at ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      error,
    );
  }

  return wrapMetaDb(db);
}

/** Create `_sqlx_migrations` + `meta` and record the pinned migration. */
function ensureMetaSchema(db: SqliteDatabase): void {
  db.exec(MIGRATIONS_DDL);
  db.exec(META_TABLE_SQL);
  db.prepare(
    `INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time)
     VALUES (?, 'create meta', 1, ?, 0)`,
  ).run(
    META_MIGRATION_ROW.version,
    Buffer.from(META_MIGRATION_ROW.checksum, "hex"),
  );
}

function wrapMetaDb(db: SqliteDatabase): MetaDb {
  return {
    get(key: string): string | undefined {
      const row = db.prepare("SELECT value FROM meta WHERE key = ?").get?.(key);
      const value = row?.["value"];
      return typeof value === "string" ? value : undefined;
    },
    set(key: string, value: string): void {
      db.prepare(
        `INSERT INTO meta (key, value, updated_at) VALUES (?, ?, strftime('%s', 'now'))
         ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = strftime('%s', 'now')`,
      ).run(key, value, value);
    },
    del(key: string): void {
      db.prepare("DELETE FROM meta WHERE key = ?").run(key);
    },
    transaction<T>(fn: () => T): T {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Connection already broken; surface the original error.
        }
        throw error;
      }
    },
    close(): void {
      db.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Session keys (crates/atuin-client/src/meta.rs)
// ---------------------------------------------------------------------------

export const META_KEY_SESSION = "session";
export const META_KEY_HUB_SESSION = "hub_session";
export const META_KEY_HUB_USER_ID = "hub_user_id";
/** Present when sync is disabled; a missing key means sync is enabled. */
export const META_KEY_SYNC_TURNED_OFF = "sync_turned_off";
/** Upstream `KEY_LAST_SYNC` — RFC 3339 timestamp of the last sync. */
export const KEY_LAST_SYNC = "last_sync_time";

/**
 * Upstream `MetaStore::last_sync`: `last_sync_time` as epoch milliseconds.
 * A missing or unparseable value maps to the Unix epoch (always due),
 * matching upstream's `None -> UNIX_EPOCH` fallback.
 */
export function lastSyncTimeMs(db: MetaDb): number {
  const raw = db.get(KEY_LAST_SYNC);
  if (raw === undefined) return 0;
  const parsed = parseRfc3339Ms(raw);
  return parsed ?? 0;
}

/**
 * Parse an RFC 3339 timestamp to epoch milliseconds. Tolerates the
 * nanosecond fractions jiff `Timestamp` emits by truncating to milliseconds.
 */
export function parseRfc3339Ms(value: string): number | undefined {
  const direct = Date.parse(value);
  if (!Number.isNaN(direct)) return direct;
  // Retry with the fractional second clamped to millisecond precision —
  // some engines reject >3 fractional digits.
  const normalized = value.replace(
    /(\.\d{3})\d+(?=[zZ]|[+-]\d{2}:?\d{2}$)/,
    "$1",
  );
  if (normalized === value) return undefined;
  const retry = Date.parse(normalized);
  return Number.isNaN(retry) ? undefined : retry;
}

/**
 * Upstream `MetaStore::save_sync_time`: store `now` as an RFC 3339
 * timestamp. `now` defaults to the current time.
 */
export function saveSyncTime(db: MetaDb, now: Date = new Date()): void {
  db.set(KEY_LAST_SYNC, now.toISOString());
}

const AUTH_STATE_KEYS = [
  META_KEY_SESSION,
  META_KEY_HUB_SESSION,
  META_KEY_HUB_USER_ID,
  META_KEY_SYNC_TURNED_OFF,
] as const;

export type MetaAuthKey = (typeof AUTH_STATE_KEYS)[number];

/** Raw values of the auth-related meta keys; absent keys are omitted. */
export type MetaAuthSnapshot = Partial<Record<MetaAuthKey, string>>;

export function snapshotAuthState(db: MetaDb): MetaAuthSnapshot {
  const snapshot: MetaAuthSnapshot = {};
  for (const key of AUTH_STATE_KEYS) {
    const value = db.get(key);
    if (value !== undefined) snapshot[key] = value;
  }
  return snapshot;
}

/**
 * Restore auth-related meta keys to a previous snapshot: keys present in the
 * snapshot are rewritten, keys absent from it are deleted. Best-effort
 * callers should still surface errors — this throws on the first failure.
 */
export function restoreAuthState(db: MetaDb, snapshot: MetaAuthSnapshot): void {
  for (const key of AUTH_STATE_KEYS) {
    const value = snapshot[key];
    if (value === undefined) {
      db.del(key);
    } else {
      db.set(key, value);
    }
  }
}

/**
 * Mirror `MetaStore::save_session`: store the session token and re-enable
 * sync by deleting `sync_turned_off`, atomically.
 */
export function saveSessionToken(db: MetaDb, token: string): void {
  db.transaction(() => {
    db.set(META_KEY_SESSION, token);
    db.del(META_KEY_SYNC_TURNED_OFF);
  });
}

/**
 * Mirror `MetaStore::save_hub_session`: store the Hub API token in the
 * `hub_session` slot, record `userId` in `hub_user_id` (deleting it when the
 * Hub did not say whose the token is), and re-enable sync — atomically.
 */
export function saveHubSessionToken(
  db: MetaDb,
  token: string,
  userId: string | undefined,
): void {
  db.transaction(() => {
    db.set(META_KEY_HUB_SESSION, token);
    if (userId === undefined) {
      db.del(META_KEY_HUB_USER_ID);
    } else {
      db.set(META_KEY_HUB_USER_ID, userId);
    }
    db.del(META_KEY_SYNC_TURNED_OFF);
  });
}

/** Mirror `MetaStore::delete_session` + `delete_hub_session` (rollback). */
export function deleteSessions(db: MetaDb): void {
  db.transaction(() => {
    db.del(META_KEY_SESSION);
    db.del(META_KEY_HUB_SESSION);
    db.del(META_KEY_HUB_USER_ID);
  });
}

// ---------------------------------------------------------------------------
// Production deps
// ---------------------------------------------------------------------------

/** Real host dependencies for `openMetaStore`. */
export function createNodeMetaDeps(
  overrides?: Partial<MetaStoreDeps>,
): MetaStoreDeps {
  return {
    exists: (path) => existsSync(path),
    mkdir: (path) => {
      mkdirSync(path, { recursive: true });
    },
    openDatabase: (path) => {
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
    },
    ...overrides,
  };
}
