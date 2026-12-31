/**
 * Read-write access to Atuin's `records.db` encrypted record store
 * (`crates/atuin-client/src/record/sqlite_store.rs` at 18.30.x).
 *
 * The `store` table is the append-only series log: each row is
 * `(id, idx, host, tag, timestamp, version, data, cek)` where `idx` is
 * unique per `(host, tag)` and `data`/`cek` hold the packed
 * `EncryptedBytes` BLOBs for encrypted tags.
 *
 * `pushUnique` mirrors upstream's optimistic-index arbitration: the caller
 * computes `idx = last(series) + 1`, and `insert or ignore` plus the
 * `record_uniq` index decides conflicts — a lost race returns `false` so the
 * caller recomputes and retries. An `id` already present counts as success
 * (idempotent re-push).
 *
 * A missing file is created with the pinned 18.30.x schema (all three
 * record migrations applied); an existing file must verify against the pin
 * or the open fails closed.
 */

import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import type { SqliteDatabase, SqliteStatement } from "../state/meta";
import { PINNED_SCHEMA, type PinnedMigration } from "../state/schema";
import { verifyPinnedSchema, type SqliteReader } from "../state/store";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type RecordsStoreErrorCode =
  | "records.incompatible"
  | "records.unreadable"
  | "records.io";

export class RecordsStoreError extends Error {
  readonly code: RecordsStoreErrorCode;

  constructor(code: RecordsStoreErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = "RecordsStoreError";
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

// ---------------------------------------------------------------------------
// SQLite surface (shared shape with the meta store)
// ---------------------------------------------------------------------------

export interface RecordsStoreDeps {
  exists(path: string): boolean;
  /** Create `path`'s parent directory (recursive). */
  mkdir(path: string): void;
  /** Open `path` read-write, creating the file when missing. */
  openDatabase(path: string): SqliteDatabase;
}

// ---------------------------------------------------------------------------
// RecordsStore handle
// ---------------------------------------------------------------------------

/** One `store` row to append (packed encrypted form). */
export interface StoreRecordInsert {
  /** Record id, hyphenated UUID (upstream binds `as_hyphenated`). */
  id: string;
  /** Series index; unique per `(host, tag)`. */
  idx: number;
  /** Host id, hyphenated UUID. */
  host: string;
  tag: string;
  /** Creation time, unix nanoseconds. */
  timestampNs: bigint;
  /** Record format version, e.g. `"v2"`. */
  version: string;
  /** Packed `EncryptedBytes.data` (nonce || ciphertext || tag). */
  data: Uint8Array;
  /** Packed `EncryptedBytes.cek` (wpk || kid, 129 bytes). */
  cek: Uint8Array;
}

export interface RecordsStore {
  /**
   * Highest `idx` in the `(host, tag)` series, or `undefined` when empty —
   * upstream `SqliteStore::last` reduced to its index.
   */
  lastIdx(host: string, tag: string): number | undefined;
  /**
   * `insert or ignore` + idempotent re-push check, mirroring upstream
   * `push_unique`. `true` when stored (fresh or own id already present),
   * `false` when the `(host, tag, idx)` slot was claimed by another record.
   */
  pushUnique(record: StoreRecordInsert): boolean;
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

// Final schema after the three pinned record migrations
// (20230531212437, 20231127090831, 20260723000000).
const RECORDS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS records (
  id TEXT PRIMARY KEY,
  parent TEXT UNIQUE,
  host TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  tag TEXT NOT NULL,
  version TEXT NOT NULL,
  data BLOB NOT NULL,
  cek BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS host_idx ON records (host);
CREATE INDEX IF NOT EXISTS tag_idx ON records (tag);
CREATE INDEX IF NOT EXISTS host_tag_idx ON records (host, tag);

CREATE TABLE IF NOT EXISTS store (
  id TEXT PRIMARY KEY,
  idx INTEGER,
  host TEXT NOT NULL,
  tag TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  version TEXT NOT NULL,
  data BLOB NOT NULL,
  cek BLOB NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS record_uniq ON store(host, tag, idx);
CREATE INDEX IF NOT EXISTS idx_store_tag_timestamp ON store(tag, timestamp);
`;

const RECORD_MIGRATIONS: readonly PinnedMigration[] =
  PINNED_SCHEMA.records.migrations;

/**
 * Open `path` as the records store, creating and migrating it when missing.
 * Throws `RecordsStoreError` when an existing file does not match the pinned
 * 18.30.x schema — writes to an unknown schema fail closed.
 */
export function openRecordsStore(
  path: string,
  deps: RecordsStoreDeps,
): RecordsStore {
  let db: SqliteDatabase;
  try {
    if (!deps.exists(path)) {
      deps.mkdir(dirname(path));
      db = deps.openDatabase(path);
      ensureRecordsSchema(db);
    } else {
      db = deps.openDatabase(path);
      const reader: SqliteReader = {
        all: (sql) => db.prepare(sql).all(),
        // The borrowed handle stays open — `db` is returned to the caller.
        close: () => {
          /* intentionally empty */
        },
      };
      const verdict = verifyPinnedSchema("records", reader);
      if (verdict.state !== "compatible") {
        db.close();
        const code: RecordsStoreErrorCode =
          verdict.state === "incompatible"
            ? "records.incompatible"
            : "records.unreadable";
        throw new RecordsStoreError(
          code,
          `records.db at ${path} is not verifiably the pinned Atuin 18.30.x schema (${verdict.state}${
            verdict.detail !== undefined ? `: ${verdict.detail}` : ""
          }) — refusing to append records`,
        );
      }
    }
  } catch (error) {
    if (error instanceof RecordsStoreError) throw error;
    throw new RecordsStoreError(
      "records.io",
      `could not open records.db at ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      error,
    );
  }

  return wrapRecordsStore(db);
}

/** Create `_sqlx_migrations` + the final records schema and record the pin. */
function ensureRecordsSchema(db: SqliteDatabase): void {
  db.exec(MIGRATIONS_DDL);
  db.exec(RECORDS_SCHEMA_SQL);
  const insert = db.prepare(
    `INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time)
     VALUES (?, ?, 1, ?, 0)`,
  );
  for (const migration of RECORD_MIGRATIONS) {
    insert.run(
      migration.version,
      `migration ${migration.version}`,
      Buffer.from(migration.checksum, "hex"),
    );
  }
}

function asSafeIdx(value: unknown): number | undefined {
  const n = typeof value === "bigint" ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0
    ? n
    : undefined;
}

function wrapRecordsStore(db: SqliteDatabase): RecordsStore {
  const lastIdxStmt: SqliteStatement = db.prepare(
    "SELECT MAX(idx) AS max_idx FROM store WHERE host = ? AND tag = ?",
  );
  const insertStmt: SqliteStatement = db.prepare(
    `INSERT OR IGNORE INTO store(id, idx, host, tag, timestamp, version, data, cek)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const containsStmt: SqliteStatement = db.prepare(
    "SELECT 1 AS present FROM store WHERE id = ? LIMIT 1",
  );

  return {
    lastIdx(host, tag) {
      const row = lastIdxStmt.get?.(host, tag);
      return asSafeIdx(row?.["max_idx"]);
    },

    pushUnique(record) {
      const result = insertStmt.run(
        record.id,
        record.idx,
        record.host,
        record.tag,
        record.timestampNs,
        record.version,
        record.data,
        record.cek,
      ) as { changes?: number | bigint } | undefined;
      const rawChanges = result?.changes;
      const changes =
        typeof rawChanges === "bigint" ? Number(rawChanges) : rawChanges;
      if (changes === 1) {
        return true;
      }
      // `insert or ignore` swallowed a conflict: either our own id is already
      // stored (idempotent re-push -> success) or a racer took the
      // `(host, tag, idx)` slot (-> retry with a fresh idx).
      const row = containsStmt.get?.(record.id);
      return row !== undefined;
    },

    close() {
      db.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Production deps
// ---------------------------------------------------------------------------

/** Real host dependencies for `openRecordsStore`. */
export function createNodeRecordsStoreDeps(
  overrides?: Partial<RecordsStoreDeps>,
): RecordsStoreDeps {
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
