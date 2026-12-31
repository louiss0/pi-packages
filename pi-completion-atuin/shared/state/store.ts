/**
 * Pi-free inspection of Atuin's local SQLite stores (`history.db`,
 * `records.db`, `meta.db`) against the pinned 18.30.x schema.
 *
 * Compatibility is decided by `_sqlx_migrations` — the table sqlx itself
 * maintains — not by `PRAGMA user_version`: the applied version set must
 * equal the pinned set exactly, every row must be `success = 1`, and every
 * checksum must match the vendored SHA-384 of the pinned migration bytes.
 * The expected tables are then confirmed in `sqlite_master`.
 *
 * Databases are opened read-only with a busy timeout; nothing here writes,
 * migrates, or creates files.
 */

import { PINNED_SCHEMA } from "./schema";
import type {
  AtuinDbLocation,
  AtuinSchemaMismatch,
  AtuinStoreInspection,
  AtuinStoreKind,
} from "./types";

/** Minimal read-only SQLite surface the inspector needs. */
export interface SqliteReader {
  /** Run `sql` and return rows as plain objects. */
  all(sql: string): Record<string, unknown>[];
  close(): void;
}

export type SqliteOpener = (path: string) => SqliteReader;

export interface StoreInspectDeps {
  /** Filesystem existence check (`fs.existsSync` in production). */
  exists: (path: string) => boolean;
  /** Open a SQLite database read-only; may throw on non-SQLite input. */
  openSqlite: SqliteOpener;
}

interface SchemaVerdict {
  state: "compatible" | "incompatible" | "unknown";
  schemaVersion?: number;
  appliedMigrations?: number;
  mismatch?: AtuinSchemaMismatch;
  detail?: string;
}

function blobToHex(value: unknown): string | undefined {
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString("hex");
  }
  if (typeof value === "string") {
    return value.toLowerCase();
  }
  return undefined;
}

function asVersion(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  return undefined;
}

/**
 * `verifyPinnedSchema` compares `success` with `!== 1`, which a
 * `readBigInts` connection reports as `1n`. The verification queries only
 * touch small integer columns, so shrink any safe-range bigint back to a
 * number for that one adapter; query results keep full bigint precision.
 */
export function shrinkSafeBigInts(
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
 * Compare an open database's `_sqlx_migrations` contents and table set
 * against the pinned schema for `kind`.
 */
export function verifyPinnedSchema(
  kind: AtuinStoreKind,
  db: SqliteReader,
): SchemaVerdict {
  const pinned = PINNED_SCHEMA[kind];
  const pinnedByVersion = new Map(
    pinned.migrations.map((migration) => [migration.version, migration]),
  );

  let migrationRows: Record<string, unknown>[];
  try {
    migrationRows = db.all(
      "SELECT version, success, checksum FROM _sqlx_migrations ORDER BY version",
    );
  } catch {
    return {
      state: "unknown",
      mismatch: "missing-migrations-table",
      detail: "no _sqlx_migrations table — not a recognizable Atuin store",
    };
  }

  const appliedVersions = new Set<number>();
  for (const row of migrationRows) {
    const version = asVersion(row["version"]);
    if (version !== undefined) {
      appliedVersions.add(version);
    }
  }

  const pinnedVersions = new Set(pinnedByVersion.keys());
  const missingPinned = [...pinnedVersions].filter(
    (v) => !appliedVersions.has(v),
  );
  const unexpected = [...appliedVersions].filter((v) => !pinnedVersions.has(v));

  if (unexpected.length > 0) {
    return {
      state: "incompatible",
      mismatch: "ahead",
      appliedMigrations: appliedVersions.size,
      detail: `applied migrations not in pinned ${pinnedLatestLabel(kind)} set: ${unexpected
        .sort((a, b) => a - b)
        .join(", ")}`,
    };
  }
  if (missingPinned.length > 0) {
    return {
      state: "incompatible",
      mismatch: "outdated",
      appliedMigrations: appliedVersions.size,
      detail: `missing pinned migrations: ${missingPinned
        .sort((a, b) => a - b)
        .join(", ")}`,
    };
  }

  for (const row of migrationRows) {
    const version = asVersion(row["version"]);
    const success = row["success"];
    // `1n` covers connections opened with `readBigInts` (the sync service's
    // shared opener); `1`/`true` cover the default node:sqlite decoding.
    if (success !== 1 && success !== true && success !== 1n) {
      return {
        state: "incompatible",
        mismatch: "failed-migration",
        appliedMigrations: appliedVersions.size,
        detail: `migration ${version ?? "?"} recorded as failed`,
      };
    }
    const expected =
      version !== undefined ? pinnedByVersion.get(version) : undefined;
    const actualHex = blobToHex(row["checksum"]);
    if (
      expected === undefined ||
      actualHex === undefined ||
      actualHex !== expected.checksum
    ) {
      return {
        state: "incompatible",
        mismatch: "checksum-mismatch",
        appliedMigrations: appliedVersions.size,
        detail: `migration ${version ?? "?"} checksum does not match the pinned 18.30.x set`,
      };
    }
  }

  let tableRows: Record<string, unknown>[];
  try {
    tableRows = db.all("SELECT name FROM sqlite_master WHERE type = 'table'");
  } catch {
    return {
      state: "unknown",
      appliedMigrations: appliedVersions.size,
      detail: "could not list tables",
    };
  }
  const present = new Set(tableRows.map((row) => row["name"]));
  const missingTable = pinned.tables.find((table) => !present.has(table));
  if (missingTable !== undefined) {
    return {
      state: "incompatible",
      mismatch: "missing-table",
      appliedMigrations: appliedVersions.size,
      detail: `expected table "${missingTable}" is missing`,
    };
  }

  return {
    state: "compatible",
    schemaVersion: Math.max(...appliedVersions),
    appliedMigrations: appliedVersions.size,
  };
}

function pinnedLatestLabel(kind: AtuinStoreKind): string {
  const versions = PINNED_SCHEMA[kind].migrations.map((m) => m.version);
  return `18.30.x (latest ${Math.max(...versions)})`;
}

function locationLabel(location: AtuinDbLocation): {
  location: string;
  locationKind: AtuinStoreInspection["locationKind"];
} {
  switch (location.kind) {
    case "file":
      return { location: location.path, locationKind: "file" };
    case "uri":
      return { location: location.value, locationKind: "uri" };
    case "memory":
      return { location: ":memory:", locationKind: "memory" };
  }
}

/**
 * Inspect one store end to end: resolve location kind, check existence, open
 * read-only, verify the pinned schema.
 */
export function inspectStore(
  kind: AtuinStoreKind,
  location: AtuinDbLocation,
  deps: StoreInspectDeps,
): AtuinStoreInspection {
  const { location: label, locationKind } = locationLabel(location);

  if (locationKind !== "file") {
    return {
      kind,
      location: label,
      locationKind,
      state: "unknown",
      writeCompatible: false,
      detail:
        locationKind === "memory"
          ? "in-memory database — schema cannot be inspected"
          : "URI database location — schema cannot be inspected read-only",
    };
  }

  const path = label;
  if (!deps.exists(path)) {
    return {
      kind,
      location: path,
      locationKind: "file",
      state: "missing",
      writeCompatible: false,
      detail: "store file does not exist",
    };
  }

  let db: SqliteReader;
  try {
    db = deps.openSqlite(path);
  } catch (error) {
    return {
      kind,
      location: path,
      locationKind: "file",
      state: "unknown",
      writeCompatible: false,
      detail: `could not open as SQLite: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  try {
    const verdict = verifyPinnedSchema(kind, db);
    return {
      kind,
      location: path,
      locationKind: "file",
      state: verdict.state,
      writeCompatible: verdict.state === "compatible",
      ...(verdict.schemaVersion !== undefined
        ? { schemaVersion: verdict.schemaVersion }
        : {}),
      ...(verdict.appliedMigrations !== undefined
        ? { appliedMigrations: verdict.appliedMigrations }
        : {}),
      ...(verdict.mismatch !== undefined ? { mismatch: verdict.mismatch } : {}),
      ...(verdict.detail !== undefined ? { detail: verdict.detail } : {}),
    };
  } finally {
    db.close();
  }
}
