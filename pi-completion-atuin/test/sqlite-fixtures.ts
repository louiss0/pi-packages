/**
 * Test fixtures for Atuin store inspection: builds real SQLite files with
 * `_sqlx_migrations` contents matching (or diverging from) the pinned
 * 18.30.x schema, and opens them read-only like production does.
 */

import { DatabaseSync } from "node:sqlite";

import { PINNED_SCHEMA } from "../shared/state/schema";
import type { SqliteReader } from "../shared/state/store";
import type { AtuinStoreKind } from "../shared/state/types";

export const MIGRATIONS_DDL = `CREATE TABLE _sqlx_migrations (
  version BIGINT PRIMARY KEY,
  description TEXT NOT NULL,
  installed_on TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  success BOOLEAN NOT NULL,
  checksum BLOB NOT NULL,
  execution_time BIGINT NOT NULL
)`;

export interface FixtureMigration {
  version: number;
  checksum: string;
  success?: boolean;
}

export interface SqliteFixtureOptions {
  /** Pinned migrations to record; defaults to the full pinned set. */
  migrations?: FixtureMigration[];
  /** Extra applied versions not in the pinned set. */
  extraVersions?: number[];
  /** Tables to create; defaults to the pinned expectation. */
  tables?: string[];
  /** Skip the _sqlx_migrations table entirely. */
  noMigrationsTable?: boolean;
}

export function pinnedMigrationRows(kind: AtuinStoreKind): FixtureMigration[] {
  return PINNED_SCHEMA[kind].migrations.map((migration) => ({
    version: migration.version,
    checksum: migration.checksum,
    success: true,
  }));
}

/** Build a fixture SQLite file at `path`. */
export function makeSqliteDb(
  path: string,
  kind: AtuinStoreKind,
  options: SqliteFixtureOptions = {},
): void {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = DELETE");
    if (!options.noMigrationsTable) {
      db.exec(MIGRATIONS_DDL);
      const insert = db.prepare(
        "INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time) VALUES (?, 'fixture', ?, ?, 0)",
      );
      const rows = options.migrations ?? pinnedMigrationRows(kind);
      for (const row of rows) {
        insert.run(
          row.version,
          row.success === false ? 0 : 1,
          Buffer.from(row.checksum, "hex"),
        );
      }
      for (const version of options.extraVersions ?? []) {
        insert.run(version, 1, Buffer.from("00".repeat(48), "hex"));
      }
    }
    for (const table of options.tables ?? [...PINNED_SCHEMA[kind].tables]) {
      db.exec(`CREATE TABLE "${table}" (id TEXT PRIMARY KEY)`);
    }
  } finally {
    db.close();
  }
}

/** Open a fixture the way production does: read-only + busy timeout. */
export function openReadOnlySqlite(path: string): SqliteReader {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 1000");
  return {
    all: (sql) => db.prepare(sql).all() as Record<string, unknown>[],
    close: () => {
      db.close();
    },
  };
}
