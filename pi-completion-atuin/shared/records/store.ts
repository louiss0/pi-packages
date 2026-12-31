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

import { unpackEncryptedData, type EncryptedData } from "../crypto/envelope";
import type { SqliteDatabase, SqliteStatement } from "../state/meta";
import { PINNED_SCHEMA, type PinnedMigration } from "../state/schema";
import { verifyPinnedSchema, type SqliteReader } from "../state/store";
import { isPlaintextRecordTag } from "./tag";
import { uuidHyphenated } from "../uuid";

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

/**
 * The `(host, tag)` append-only series a record belongs to — upstream
 * `RecordSeriesKey`. `hostId`/`tag` are the wire strings stored in the
 * `store` columns (hyphenated UUID, tag name).
 */
export interface RecordSeriesKey {
  hostId: string;
  tag: string;
}

/**
 * A `store` row decoded back into upstream `Record<EncryptedData>` wire
 * form: `data` is `{raw, cek}` — the PASETO token + CEK JSON for encrypted
 * tags, or the plaintext strings for plaintext tags (`packfile`).
 */
export interface StoredRecord {
  id: string;
  idx: number;
  hostId: string;
  timestampNs: bigint;
  version: string;
  tag: string;
  data: EncryptedData;
}

/**
 * Per-series tail index across every `(host, tag)` — upstream
 * `RecordStatus` (`{hosts: {host: {tag: max_idx}}}`). Used for both the
 * local store status and the parsed remote `/api/v0/record` index.
 */
export interface RecordStatusIndex {
  hosts: Record<string, Record<string, number>>;
}

export interface RecordsStore {
  /**
   * Upstream `SqliteStore::get`: the record with this id, or `undefined`
   * when absent. `id` is the hyphenated UUID text form.
   */
  get(id: string): StoredRecord | undefined;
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
  /**
   * Upstream `SqliteStore::status`: `MAX(idx)` per `(host, tag)` series
   * across all hosts. Upstream seeks each series through `record_uniq`;
   * the grouped scan is semantically identical.
   */
  status(): RecordStatusIndex;
  /**
   * Upstream `SqliteStore::next`: records of the series with `idx >= from`,
   * ascending, at most `limit`, decoded to wire `EncryptedData` form.
   */
  next(series: RecordSeriesKey, from: number, limit: number): StoredRecord[];
  /**
   * Upstream `SqliteStore::first_gap`: the smallest `idx >= from` with no
   * record in the series — an interior hole when one exists.
   */
  firstGap(series: RecordSeriesKey, from: number): number;
  /**
   * Upstream `SqliteStore::count_in`: records of the series with
   * `start <= idx < end`.
   */
  countIn(series: RecordSeriesKey, start: number, end: number): number;
  /**
   * Upstream `SqliteStore::push_batch`: every row stored or none, via
   * `insert or ignore` inside one transaction. Duplicate ids and claimed
   * `(host, tag, idx)` slots are silently skipped, exactly like upstream.
   */
  pushBatchRows(rows: readonly StoreRecordInsert[]): void;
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
        all: (sql) => db.prepare(sql).all().map(shrinkSafeBigInts),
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

/**
 * `verifyPinnedSchema` compares `success` with `!== 1`, which a
 * `readBigInts` connection reports as `1n`. The verification queries only
 * touch small integer columns, so shrink any safe-range bigint back to a
 * number for that one adapter; query results keep full bigint precision
 * (same adapter as `shared/history/store.ts`).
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

function asStrictIdx(value: unknown, column: string): number {
  const n = asSafeIdx(value);
  if (n === undefined) {
    throw new RecordsStoreError(
      "records.unreadable",
      `store.${column} is not a non-negative safe integer`,
    );
  }
  return n;
}

function asTimestampNs(value: unknown): bigint {
  try {
    const ns = typeof value === "bigint" ? value : BigInt(value as number);
    if (ns < 0n) throw new RangeError("negative");
    return ns;
  } catch (error) {
    throw new RecordsStoreError(
      "records.unreadable",
      "store.timestamp is not a non-negative integer",
      error,
    );
  }
}

function asUuidText(value: unknown, column: string): string {
  if (typeof value !== "string") {
    throw new RecordsStoreError(
      "records.unreadable",
      `store.${column} is not text`,
    );
  }
  const parsed = uuidHyphenated(value);
  if (parsed === undefined) {
    throw new RecordsStoreError(
      "records.unreadable",
      `store.${column} is not a UUID`,
    );
  }
  return parsed;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function utf8Text(bytes: Uint8Array, column: string): string {
  try {
    return utf8Decoder.decode(bytes);
  } catch (error) {
    throw new RecordsStoreError(
      "records.unreadable",
      `store.${column} is not valid UTF-8`,
      error,
    );
  }
}

/**
 * Inverse of the packed `data`/`cek` columns — upstream `stored_data`.
 * Rows written before packed storage hold the wire form as TEXT and are
 * taken as is; sqlite is dynamically typed, so the storage class of the
 * `data` cell decides which decode applies.
 */
function storedData(row: Record<string, unknown>, tag: string): EncryptedData {
  if (row["data_type"] !== "blob") {
    if (typeof row["data"] !== "string" || typeof row["cek"] !== "string") {
      throw new RecordsStoreError(
        "records.unreadable",
        "store.data/cek TEXT row has non-text columns",
      );
    }
    return { raw: row["data"], cek: row["cek"] };
  }
  const data = row["data"];
  const cek = row["cek"];
  if (!(data instanceof Uint8Array) || !(cek instanceof Uint8Array)) {
    throw new RecordsStoreError(
      "records.unreadable",
      "store.data/cek BLOB row has non-blob columns",
    );
  }
  if (isPlaintextRecordTag(tag)) {
    return { raw: utf8Text(data, "data"), cek: utf8Text(cek, "cek") };
  }
  try {
    return unpackEncryptedData({ data, cek });
  } catch (error) {
    throw new RecordsStoreError(
      "records.unreadable",
      "store.data/cek is not packed EncryptedBytes",
      error,
    );
  }
}

function storedRecordFromRow(row: Record<string, unknown>): StoredRecord {
  const tag = row["tag"];
  if (typeof tag !== "string") {
    throw new RecordsStoreError("records.unreadable", "store.tag is not text");
  }
  const version = row["version"];
  if (typeof version !== "string") {
    throw new RecordsStoreError(
      "records.unreadable",
      "store.version is not text",
    );
  }
  return {
    id: asUuidText(row["id"], "id"),
    idx: asStrictIdx(row["idx"], "idx"),
    hostId: asUuidText(row["host"], "host"),
    timestampNs: asTimestampNs(row["timestamp"]),
    version,
    tag,
    data: storedData(row, tag),
  };
}

// `store` has 8 columns, so each row binds 8 parameters. Keep a full chunk
// within the bind-parameter floor of SQLITE_MAX_VARIABLE_NUMBER (999 on
// ancient SQLite, 32766 since 3.32) — 100 rows = 800 binds.
const PUSH_BATCH_ROWS_PER_INSERT = 100;

function wrapRecordsStore(db: SqliteDatabase): RecordsStore {
  const getStmt: SqliteStatement = db.prepare(
    `SELECT id, idx, host, tag, timestamp, version, data, cek,
            typeof(data) AS data_type, typeof(cek) AS cek_type
     FROM store WHERE id = ? LIMIT 1`,
  );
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
  const statusStmt: SqliteStatement = db.prepare(
    "SELECT host, tag, MAX(idx) AS max_idx FROM store GROUP BY host, tag",
  );
  const nextStmt: SqliteStatement = db.prepare(
    `SELECT id, idx, host, tag, timestamp, version, data, cek,
            typeof(data) AS data_type, typeof(cek) AS cek_type
     FROM store WHERE idx >= ? AND host = ? AND tag = ?
     ORDER BY idx ASC LIMIT ?`,
  );
  // Upstream `first_gap`: the smallest candidate `idx >= from` — either an
  // existing row's successor or `from` itself — absent from the series.
  const firstGapStmt: SqliteStatement = db.prepare(
    `SELECT MIN(idx) AS gap FROM (
       SELECT idx + 1 AS idx FROM store WHERE host = ?1 AND tag = ?2 AND idx >= ?3
       UNION
       SELECT ?3
     ) AS candidates
     WHERE idx NOT IN (SELECT idx FROM store WHERE host = ?1 AND tag = ?2 AND idx >= ?3)`,
  );
  const countInStmt: SqliteStatement = db.prepare(
    "SELECT COUNT(*) AS n FROM store WHERE host = ?1 AND tag = ?2 AND idx >= ?3 AND idx < ?4",
  );

  return {
    get(id) {
      const row = getStmt.get?.(id);
      return row === undefined ? undefined : storedRecordFromRow(row);
    },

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

    status() {
      const index: RecordStatusIndex = { hosts: {} };
      for (const row of statusStmt.all()) {
        const host = row["host"];
        const tag = row["tag"];
        const maxIdx = asSafeIdx(row["max_idx"]);
        if (
          typeof host !== "string" ||
          typeof tag !== "string" ||
          maxIdx === undefined
        ) {
          throw new RecordsStoreError(
            "records.unreadable",
            "store.status returned a malformed row",
          );
        }
        const tags = index.hosts[host] ?? {};
        tags[tag] = maxIdx;
        index.hosts[host] = tags;
      }
      return index;
    },

    next(series, from, limit) {
      return nextStmt
        .all(from, series.hostId, series.tag, limit)
        .map(storedRecordFromRow);
    },

    firstGap(series, from) {
      const row = firstGapStmt.get?.(series.hostId, series.tag, from);
      const gap = asSafeIdx(row?.["gap"]);
      // `map_or(from)`: no candidate means every idx >= from is present.
      return gap ?? from;
    },

    countIn(series, start, end) {
      const row = countInStmt.get?.(series.hostId, series.tag, start, end);
      const n = asSafeIdx(row?.["n"]);
      if (n === undefined) {
        throw new RecordsStoreError(
          "records.unreadable",
          "store.count returned a malformed row",
        );
      }
      return n;
    },

    pushBatchRows(rows) {
      if (rows.length === 0) return;
      db.exec("BEGIN");
      try {
        for (
          let offset = 0;
          offset < rows.length;
          offset += PUSH_BATCH_ROWS_PER_INSERT
        ) {
          const chunk = rows.slice(offset, offset + PUSH_BATCH_ROWS_PER_INSERT);
          const values = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?)").join(", ");
          const stmt = db.prepare(
            `INSERT OR IGNORE INTO store(id, idx, host, tag, timestamp, version, data, cek)
             VALUES ${values}`,
          );
          stmt.run(
            ...chunk.flatMap((record) => [
              record.id,
              record.idx,
              record.host,
              record.tag,
              record.timestampNs,
              record.version,
              record.data,
              record.cek,
            ]),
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
      // `readBigInts`: `store.timestamp` holds unix nanoseconds (~1.8e18),
      // far beyond f64 precision — node:sqlite refuses to return it as a
      // number. Every row decoder accepts bigint (`asSafeIdx`,
      // `asTimestampNs`, the `changes` check in `pushUnique`).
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
    ...overrides,
  };
}
