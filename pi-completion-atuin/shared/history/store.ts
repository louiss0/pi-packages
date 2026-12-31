/**
 * Pi-free read-only access to Atuin's plaintext `history.db`.
 *
 * Opens the database with `node:sqlite` `DatabaseSync` in read-only mode,
 * sets `busy_timeout` (upstream's example posture) and `query_only` so the
 * connection cannot write even if a query were malformed, then verifies the
 * applied `_sqlx_migrations` set against the pinned 18.30.x schema from
 * `shared/state` before serving any query — an incompatible or unrecognized
 * store fails closed instead of returning partial semantics.
 *
 * Queries never cap the corpus silently: `queryCommandStats` aggregates the
 * whole filtered set in SQL, `queryEntries`/`iterateEntries` stream every
 * matching row, and only `rankCommands`' *result* list is bounded by an
 * explicit `limit`. Large-history behaviour is covered by the budget test in
 * `store.test.ts` (documented there).
 */

import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { verifyPinnedSchema } from "../state/store";
import type { AtuinStoreInspection } from "../state/types";
import { nowNs as wallClockNowNs } from "../time";
import { decodeHistoryRow } from "./entries";
import { compareRankedCommands, scoreCommandStats } from "./frecency";
import {
  compileHistoryQuery,
  historyColumnsSql,
  historyEntriesSql,
  HISTORY_ORDER_SQL,
  type SqlValue,
} from "./sql";
import type {
  AtuinHistoryStore,
  CommandRunStats,
  HistoryEntriesQuery,
  HistoryEntry,
  HistoryQuery,
  HistoryStoreOpenResult,
  HistoryStoreUnavailable,
  RankCommandsQuery,
  RankedCommand,
} from "./types";

/** Minimal read-only SQLite surface the store needs (node:sqlite-shaped). */
export interface HistorySqlStatement {
  all(...params: SqlValue[]): Record<string, unknown>[];
  iterate?(...params: SqlValue[]): Iterable<Record<string, unknown>>;
}

export interface HistorySqliteDatabase {
  prepare(sql: string): HistorySqlStatement;
  exec(sql: string): void;
  close(): void;
}

export type HistorySqliteOpener = (path: string) => HistorySqliteDatabase;

export interface HistoryStoreDeps {
  exists?: (path: string) => boolean;
  openSqlite?: HistorySqliteOpener;
}

/** `IN`-list chunk size for representative lookups — far below SQLite's
 * variable limit and keeps each query small. */
const REPRESENTATIVE_CHUNK = 400;

/**
 * `verifyPinnedSchema` (shared/state, pinned by #49) compares `success`
 * with `!== 1`, which a `readBigInts` connection reports as `1n`. The
 * verification queries only touch small integer columns, so shrink any
 * safe-range bigint back to a number for that one adapter; query results
 * keep full bigint precision.
 */
function shrinkSafeBigInts(
  row: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] =
      typeof value === "bigint" &&
      value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(value)
        : value;
  }
  return out;
}

/**
 * Production opener: `DatabaseSync` read-only with bigint integers (the
 * nanosecond `timestamp` column exceeds f64 precision), a 1s busy timeout,
 * and `query_only` as a SQL-level write guard on top of the read-only VFS.
 */
export function openNodeHistorySqlite(path: string): HistorySqliteDatabase {
  const db = new DatabaseSync(path, { readOnly: true, readBigInts: true });
  db.exec("PRAGMA busy_timeout = 1000");
  db.exec("PRAGMA query_only = ON");
  return {
    prepare: (sql) => {
      const statement = db.prepare(sql);
      return {
        all: (...params) =>
          statement.all(...params) as Record<string, unknown>[],
        iterate: (...params) =>
          statement.iterate(...params) as Iterable<Record<string, unknown>>,
      };
    },
    exec: (sql) => {
      db.exec(sql);
    },
    close: () => {
      db.close();
    },
  };
}

function unavailable(
  state: AtuinStoreInspection["state"],
  detail: string,
  extra?: Partial<HistoryStoreUnavailable>,
): HistoryStoreOpenResult {
  return {
    ok: false,
    unavailable: { state, detail, ...extra },
  };
}

/**
 * Open `history.db` read-only after pinned-schema verification. Returns a
 * discriminated result rather than throwing so callers can degrade
 * explicitly: `missing` for absent files, `incompatible`/`unknown` for
 * stores that fail the 18.30.x pin.
 */
export function openAtuinHistoryStore(
  path: string,
  deps: HistoryStoreDeps = {},
): HistoryStoreOpenResult {
  const exists = deps.exists ?? existsSync;
  const openSqlite = deps.openSqlite ?? openNodeHistorySqlite;

  if (!exists(path)) {
    return unavailable("missing", "history.db does not exist");
  }

  let db: HistorySqliteDatabase;
  try {
    db = openSqlite(path);
  } catch (error) {
    return unavailable(
      "unknown",
      `could not open history.db read-only: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // `verifyPinnedSchema` only issues SELECTs; the adapter keeps `close` a
  // no-op so the store owns the connection's lifetime.
  const verdict = verifyPinnedSchema("history", {
    all: (sql) => db.prepare(sql).all().map(shrinkSafeBigInts),
    close: () => undefined,
  });

  if (verdict.state !== "compatible") {
    db.close();
    return unavailable(
      verdict.state,
      verdict.detail ?? "history.db schema is not the pinned 18.30.x schema",
      {
        ...(verdict.mismatch !== undefined
          ? { mismatch: verdict.mismatch }
          : {}),
        ...(verdict.appliedMigrations !== undefined
          ? { appliedMigrations: verdict.appliedMigrations }
          : {}),
      },
    );
  }

  return { ok: true, store: new AtuinHistoryStoreImpl(db, path) };
}

class AtuinHistoryStoreImpl implements AtuinHistoryStore {
  readonly path: string;

  constructor(
    private readonly db: HistorySqliteDatabase,
    path: string,
  ) {
    this.path = path;
  }

  close(): void {
    this.db.close();
  }

  private all(sql: string, params: SqlValue[]): Record<string, unknown>[] {
    return this.db.prepare(sql).all(...params);
  }

  countEntries(query?: Pick<HistoryQuery, "modes" | "context">): number {
    const compiled = compileHistoryQuery({
      context: query?.context ?? { session: "", cwd: "", host: "" },
      modes: query?.modes ?? ["global"],
    });
    const rows = this.all(
      `SELECT COUNT(*) AS n FROM history ${compiled.whereSql}`,
      compiled.params,
    );
    const value = rows[0]?.["n"];
    return typeof value === "bigint" ? Number(value) : Number(value ?? 0);
  }

  queryEntries(query: HistoryEntriesQuery): HistoryEntry[] {
    const { sql, params } = historyEntriesSql(query);
    return this.all(sql, params).map(decodeHistoryRow);
  }

  iterateEntries(query: HistoryEntriesQuery): Iterable<HistoryEntry> {
    const { sql, params } = historyEntriesSql(query);
    const statement = this.db.prepare(sql);
    const iterate = statement.iterate;
    if (iterate === undefined) {
      // Fallback for sqlite seams without streaming: decode eagerly.
      return statement.all(...params).map(decodeHistoryRow);
    }
    return (function* () {
      for (const row of iterate.call(statement, ...params)) {
        yield decodeHistoryRow(row);
      }
    })();
  }

  queryCommandStats(
    query: HistoryQuery,
    options?: { excludeAllFailed?: boolean },
  ): CommandRunStats[] {
    const compiled = compileHistoryQuery(query);
    // `cwd = ?` binds first (SELECT precedes WHERE textually). `SUM` over the
    // 0/1 comparison counts runs in the current directory for the boost.
    // `excludeAllFailed` keeps only commands with at least one run that did
    // not definitively fail (`exit = 0` or the `-1` unknown sentinel).
    const having =
      options?.excludeAllFailed === true
        ? " HAVING SUM(exit = 0 OR exit = -1) > 0"
        : "";
    const rows = this.all(
      `SELECT command, COUNT(*) AS runs, MAX(timestamp) AS last_ts, ` +
        `COALESCE(SUM(cwd = ?), 0) AS cwd_runs ` +
        `FROM history ${compiled.whereSql} GROUP BY command${having}`,
      [query.context.cwd, ...compiled.params],
    );
    return rows.map((row) => ({
      command: String(row["command"]),
      runs: Number(row["runs"]),
      lastTimestampNs: BigInt(row["last_ts"] as bigint | number | string),
      cwdRuns: Number(row["cwd_runs"]),
    }));
  }

  rankCommands(query: RankCommandsQuery): RankedCommand[] {
    const stats = this.queryCommandStats(query, {
      excludeAllFailed: query.excludeAllFailed === true,
    });
    const nowNs = query.nowNs ?? wallClockNowNs();
    const scored = stats.map((stat) => ({
      ...stat,
      score: scoreCommandStats(stat, {
        nowNs,
        ...(query.cwdBoost !== undefined ? { cwdBoost: query.cwdBoost } : {}),
        ...(query.frecencyMultipliers !== undefined
          ? { frecencyMultipliers: query.frecencyMultipliers }
          : {}),
      }).score,
    }));
    scored.sort(compareRankedCommands);
    const top =
      query.limit === undefined ? scored : scored.slice(0, query.limit);
    const representatives = this.representativeEntries(query, top);

    return top.map((stat) => ({
      command: stat.command,
      representative: representatives.get(stat.command) ?? {
        // Unreachable in practice — the representative query applies the same
        // filters — but keep the type total without fabricating history.
        id: "",
        timestampNs: 0n,
        durationNs: 0n,
        exit: 0,
        command: stat.command,
        cwd: "",
        session: "",
        hostname: "",
        author: "",
      },
      runs: stat.runs,
      lastTimestampNs: stat.lastTimestampNs,
      cwdRuns: stat.cwdRuns,
      score: stat.score,
    }));
  }

  /**
   * Newest row per command inside the same filtered corpus, fetched only for
   * the ranked top-N — the corpus scan itself already happened in
   * `queryCommandStats`.
   */
  private representativeEntries(
    query: RankCommandsQuery,
    top: readonly CommandRunStats[],
  ): Map<string, HistoryEntry> {
    const compiled = compileHistoryQuery(query);
    const found = new Map<string, HistoryEntry>();
    const columns = historyColumnsSql();

    for (let start = 0; start < top.length; start += REPRESENTATIVE_CHUNK) {
      const chunk = top.slice(start, start + REPRESENTATIVE_CHUNK);
      const placeholders = chunk.map(() => "?").join(", ");
      // `whereSql` is "" only when nothing restricts the corpus (all-global
      // modes + includeDeleted); the IN list still needs a WHERE.
      const conjunction =
        compiled.whereSql === "" ? "WHERE" : `${compiled.whereSql} AND`;
      const rows = this.all(
        `SELECT ${columns} FROM history ${conjunction} command IN (${placeholders}) ${HISTORY_ORDER_SQL}`,
        [...compiled.params, ...chunk.map((stat) => stat.command)],
      );
      for (const row of rows) {
        const entry = decodeHistoryRow(row);
        // Rows arrive newest-first globally, so the first sighting of each
        // command is its newest representative (upstream's
        // `(timestamp, rowid)` ordering).
        if (!found.has(entry.command)) {
          found.set(entry.command, entry);
        }
      }
    }
    return found;
  }
}
