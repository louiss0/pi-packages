/**
 * `node:sqlite` adapter for the Pi-free `SqliteDatabase` surface declared in
 * `shared/state/meta.ts`. Every store that opens `history.db`, `records.db`,
 * or the meta database through `node:sqlite` shares this one adapter so the
 * busy-timeout pragma and statement marshalling stay identical.
 */

import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import type { SqliteDatabase } from "./state/meta";

/**
 * Open `path` read-write through `node:sqlite`, applying the shared
 * `busy_timeout` and the `SqliteDatabase` statement adapter. Pass
 * `{ readBigInts: true }` for stores whose integer columns exceed f64
 * precision (nanosecond timestamps); every row decoder must then accept
 * `bigint`.
 */
export function openNodeSqliteDatabase(
  path: string,
  options: { readBigInts?: boolean } = {},
): SqliteDatabase {
  const db =
    options.readBigInts === true
      ? new DatabaseSync(path, { readBigInts: true })
      : new DatabaseSync(path);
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
