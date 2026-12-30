/**
 * Fixtures for the read-only history query engine: builds a real `history.db`
 * by applying the vendored pinned 18.30.x migration files in order, records
 * the matching `_sqlx_migrations` rows, and inserts `history` rows.
 */

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { MIGRATIONS_DDL, pinnedMigrationRows } from "./sqlite-fixtures";

const FIXTURES_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "atuin-migrations",
  "history",
);

/** One `history` row; fields mirror the pinned column set. */
export interface HistoryFixtureRow {
  id: string;
  /** Unix nanoseconds. */
  timestamp: bigint | number;
  /** Nanoseconds; `-1` for unknown/running (upstream sentinel). */
  duration?: bigint | number;
  exit?: number | bigint;
  command: string;
  cwd: string;
  session: string;
  /** `host:user` command origin. */
  hostname: string;
  /** Unix nanoseconds; set only for soft-deleted rows. */
  deletedAt?: bigint | number;
  author?: string | null;
  intent?: string | null;
  shell?: string | null;
  /** 1 = user, 2 = agent (upstream `AuthorKind`); null/undefined = unstated. */
  authorKind?: number | null;
}

function migrationFiles(): { version: number; sql: string }[] {
  return readdirSync(FIXTURES_DIR)
    .filter((name) => /^\d+.*\.sql$/.test(name))
    .map((name) => ({
      version: Number(name.split("_")[0]),
      sql: readFileSync(join(FIXTURES_DIR, name), "utf8"),
    }))
    .sort((a, b) => a.version - b.version);
}

/** Apply the pinned migration set + `_sqlx_migrations` rows to `db`. */
export function applyPinnedHistorySchema(db: DatabaseSync): void {
  db.exec(MIGRATIONS_DDL);
  const insert = db.prepare(
    "INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time) VALUES (?, ?, ?, ?, ?)",
  );
  for (const row of pinnedMigrationRows("history")) {
    insert.run(
      row.version,
      "fixture",
      row.success === false ? 0 : 1,
      Buffer.from(row.checksum, "hex"),
      0,
    );
  }
  for (const migration of migrationFiles()) {
    db.exec(migration.sql);
  }
}

const INSERT_SQL = `INSERT INTO history
  (id, timestamp, duration, exit, command, cwd, session, hostname,
   deleted_at, author, intent, shell, author_kind)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** Insert `rows` inside the caller's transaction (or autocommit). */
export function insertHistoryRows(
  db: DatabaseSync,
  rows: readonly HistoryFixtureRow[],
): void {
  const insert = db.prepare(INSERT_SQL);
  for (const row of rows) {
    insert.run(
      row.id,
      BigInt(row.timestamp),
      BigInt(row.duration ?? -1),
      row.exit ?? 0,
      row.command,
      row.cwd,
      row.session,
      row.hostname,
      row.deletedAt === undefined ? null : BigInt(row.deletedAt),
      row.author ?? null,
      row.intent ?? null,
      row.shell ?? null,
      row.authorKind ?? null,
    );
  }
}

/**
 * Build a `history.db` fixture at `path` with the full pinned schema and the
 * given rows. Uses `DELETE` journal mode like the other fixtures so the
 * read-only opener works without WAL side-files.
 */
export function makeHistoryDb(
  path: string,
  rows: readonly HistoryFixtureRow[] = [],
): void {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = DELETE");
    applyPinnedHistorySchema(db);
    db.exec("BEGIN");
    try {
      insertHistoryRows(db, rows);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

/** A valid fixture row with upstream-ish defaults; override per test. */
export function historyRow(
  overrides: Partial<HistoryFixtureRow> & { command: string },
): HistoryFixtureRow {
  return {
    id: overrides.id ?? randomUUID().replaceAll("-", ""),
    timestamp: overrides.timestamp ?? 1_700_000_000_000_000_000n,
    duration: overrides.duration ?? 1_000_000n,
    exit: overrides.exit ?? 0,
    cwd: overrides.cwd ?? "/work/project",
    session: overrides.session ?? "session-1",
    hostname: overrides.hostname ?? "host:user",
    ...overrides,
  };
}
