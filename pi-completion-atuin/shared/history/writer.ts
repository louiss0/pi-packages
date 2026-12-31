/**
 * Read-write access to Atuin's plaintext `history.db` for the recording
 * path (`crates/atuin-client/src/database.rs` `save_raw` at 18.30.x).
 *
 * This is the materialized half of record-first writing: the encrypted
 * `records.db` row is authoritative, and this table is the local plaintext
 * projection that completion and `atuin history list` read. Rows are
 * inserted with `insert or ignore`, matching upstream — idempotent under
 * replay (the `unique(timestamp, cwd, command)` constraint and the `id`
 * primary key both absorb duplicates).
 *
 * A missing file is created with the final pinned 18.30.x schema (all
 * thirteen history migrations' end state plus their `_sqlx_migrations`
 * rows); an existing file must verify against the pin or the open fails
 * closed.
 */

import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import type { SqliteDatabase } from "../state/meta";
import { PINNED_SCHEMA, type PinnedMigration } from "../state/schema";
import { verifyPinnedSchema, type SqliteReader } from "../state/store";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type HistoryWriterErrorCode =
  | "history.incompatible"
  | "history.unreadable"
  | "history.io";

export class HistoryWriterError extends Error {
  readonly code: HistoryWriterErrorCode;

  constructor(code: HistoryWriterErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = "HistoryWriterError";
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

// ---------------------------------------------------------------------------
// SQLite surface
// ---------------------------------------------------------------------------

export interface HistoryWriterDeps {
  exists(path: string): boolean;
  /** Create `path`'s parent directory (recursive). */
  mkdir(path: string): void;
  /** Open `path` read-write, creating the file when missing. */
  openDatabase(path: string): SqliteDatabase;
}

// ---------------------------------------------------------------------------
// HistoryWriter handle
// ---------------------------------------------------------------------------

/** One `history` row, mirroring the pinned column set. */
export interface HistoryWriteRow {
  /** History id, simple (hyphen-less) UUID text. */
  id: string;
  /** Command start time, unix nanoseconds. */
  timestampNs: bigint;
  /** Elapsed nanoseconds. */
  durationNs: bigint;
  /** Exit code (`-1` = unknown sentinel). */
  exit: number;
  command: string;
  cwd: string;
  session: string;
  /** `cmd_origin` display form: `"host:user"`. */
  cmdOrigin: string;
  author: string;
  intent?: string | undefined;
  /** Unix nanoseconds; only for soft-deleted rows. */
  deletedAtNs?: bigint | undefined;
  shell?: string | undefined;
  /** 1 = user, 2 = agent; `undefined` = unstated. */
  authorKind?: number | undefined;
}

export interface HistoryWriteStore {
  /**
   * `insert or ignore into history(...)` — upstream `save_raw`. Idempotent:
   * conflicts on `id` or `unique(timestamp, cwd, command)` are ignored.
   */
  insertOrIgnore(row: HistoryWriteRow): void;
  /**
   * Upstream `Database::delete_rows`: hard-delete the rows with these ids
   * (`delete from history where id in (...)`) in one transaction, chunked
   * under the bind-parameter limit. Missing ids are ignored; this is how
   * `HistoryRecord::Delete` tombstones remove plaintext rows.
   */
  deleteRows(ids: readonly string[]): void;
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

// Final `history` schema after the thirteen pinned migrations: base table +
// deleted_at/author/intent/shell/author_kind columns, the surviving indexes
// (idx_history_command was dropped by 20260723000003, events by
// 20230315220114), and the original unique(timestamp, cwd, command)
// constraint which no migration removes.
const HISTORY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS history (
  id TEXT PRIMARY KEY,
  timestamp INTEGER NOT NULL,
  duration INTEGER NOT NULL,
  exit INTEGER NOT NULL,
  command TEXT NOT NULL,
  cwd TEXT NOT NULL,
  session TEXT NOT NULL,
  hostname TEXT NOT NULL,
  deleted_at INTEGER,
  author TEXT,
  intent TEXT,
  shell TEXT,
  author_kind INTEGER,
  UNIQUE(timestamp, cwd, command)
);
CREATE INDEX IF NOT EXISTS idx_history_timestamp ON history(timestamp);
CREATE INDEX IF NOT EXISTS idx_history_command_timestamp ON history(command, timestamp);
CREATE INDEX IF NOT EXISTS idx_history_active_timestamp ON history(timestamp)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_history_session_timestamp ON history(session, timestamp)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_history_cwd_timestamp ON history(cwd, timestamp)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_history_hostname_timestamp ON history(lower(hostname), timestamp)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_history_user_active_timestamp ON history(timestamp)
  WHERE deleted_at IS NULL AND (author_kind IS NULL OR author_kind != 2);
`;

const HISTORY_MIGRATIONS: readonly PinnedMigration[] =
  PINNED_SCHEMA.history.migrations;

/**
 * Open `path` as the history write store, creating and migrating it when
 * missing. Throws `HistoryWriterError` when an existing file does not match
 * the pinned 18.30.x schema — writes to an unknown schema fail closed.
 */
export function openHistoryWriteStore(
  path: string,
  deps: HistoryWriterDeps,
): HistoryWriteStore {
  let db: SqliteDatabase;
  try {
    if (!deps.exists(path)) {
      deps.mkdir(dirname(path));
      db = deps.openDatabase(path);
      ensureHistorySchema(db);
    } else {
      db = deps.openDatabase(path);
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
        const code: HistoryWriterErrorCode =
          verdict.state === "incompatible"
            ? "history.incompatible"
            : "history.unreadable";
        throw new HistoryWriterError(
          code,
          `history.db at ${path} is not verifiably the pinned Atuin 18.30.x schema (${verdict.state}${
            verdict.detail !== undefined ? `: ${verdict.detail}` : ""
          }) — refusing to materialize history`,
        );
      }
    }
  } catch (error) {
    if (error instanceof HistoryWriterError) throw error;
    throw new HistoryWriterError(
      "history.io",
      `could not open history.db at ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      error,
    );
  }

  return wrapHistoryWriteStore(db);
}

/** Create `_sqlx_migrations` + the final history schema and record the pin. */
function ensureHistorySchema(db: SqliteDatabase): void {
  db.exec(MIGRATIONS_DDL);
  db.exec(HISTORY_SCHEMA_SQL);
  const insert = db.prepare(
    `INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time)
     VALUES (?, ?, 1, ?, 0)`,
  );
  for (const migration of HISTORY_MIGRATIONS) {
    insert.run(
      migration.version,
      `migration ${migration.version}`,
      Buffer.from(migration.checksum, "hex"),
    );
  }
}

// Upstream `save_raw` column order (database.rs): id, timestamp, duration,
// exit, command, cwd, session, hostname, author, intent, deleted_at, shell,
// author_kind.
const INSERT_SQL = `INSERT OR IGNORE INTO history(
  id, timestamp, duration, exit, command, cwd, session, hostname, author, intent,
  deleted_at, shell, author_kind
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

// `delete from history where id in (...)` binds one parameter per id; keep
// each statement well under SQLITE_MAX_VARIABLE_NUMBER's floor (999).
const DELETE_IDS_PER_STATEMENT = 500;

function wrapHistoryWriteStore(db: SqliteDatabase): HistoryWriteStore {
  const insertStmt = db.prepare(INSERT_SQL);
  return {
    insertOrIgnore(row) {
      insertStmt.run(
        row.id,
        row.timestampNs,
        row.durationNs,
        BigInt(row.exit),
        row.command,
        row.cwd,
        row.session,
        row.cmdOrigin,
        row.author,
        row.intent ?? null,
        row.deletedAtNs ?? null,
        row.shell ?? null,
        row.authorKind === undefined ? null : BigInt(row.authorKind),
      );
    },
    deleteRows(ids) {
      if (ids.length === 0) return;
      db.exec("BEGIN IMMEDIATE");
      try {
        for (
          let offset = 0;
          offset < ids.length;
          offset += DELETE_IDS_PER_STATEMENT
        ) {
          const chunk = ids.slice(offset, offset + DELETE_IDS_PER_STATEMENT);
          const placeholders = chunk.map(() => "?").join(", ");
          db.prepare(`DELETE FROM history WHERE id IN (${placeholders})`).run(
            ...chunk,
          );
        }
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // The transaction is already gone; surface the original error.
        }
        throw error;
      }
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
          // The transaction is already gone; surface the original error.
        }
        throw error;
      }
    },
    close() {
      db.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Production deps
// ---------------------------------------------------------------------------

/** Real host dependencies for `openHistoryWriteStore`. */
export function createNodeHistoryWriterDeps(
  overrides?: Partial<HistoryWriterDeps>,
): HistoryWriterDeps {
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
