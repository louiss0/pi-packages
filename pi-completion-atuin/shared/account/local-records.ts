/**
 * Residual-record safety check for key changes, mirroring upstream
 * `SqliteStore::verify` (`crates/atuin-client/src/record/sqlite_store.rs`):
 * before storing a *different* encryption key, prove every non-plaintext
 * record in `records.db` can still be decrypted — otherwise the new key
 * would silently strand the user's history.
 *
 * Rows use the upstream dual storage format (`stored_data`/`stored_columns`):
 * BLOB `data`/`cek` columns hold packed `EncryptedBytes`; TEXT columns hold
 * the wire `{"data","content_encryption_key"}` fields directly. Plaintext
 * tags (`packfile`) carry no encryption and are skipped, exactly like
 * upstream's `!tag.is_plaintext()` filter.
 */

import { AtuinKey } from "../crypto/key";
import {
  decryptSync,
  recordImplicitAssertion,
  unpackEncryptedData,
  type EncryptedData,
} from "../crypto/envelope";
import type { AtuinDbLocation } from "../state/types";
import { verifyPinnedSchema, type SqliteReader } from "../state/store";

export interface ResidualRecordsDeps {
  exists(path: string): boolean;
  /** Open a SQLite database read-only; may throw on non-SQLite input. */
  openSqlite(path: string): SqliteReader;
}

export type ResidualRecordsResult =
  /** No records store file exists — nothing to strand. */
  | { kind: "absent" }
  /** Store exists but has zero non-plaintext records. */
  | { kind: "clear"; encryptedRows: number }
  /** Every non-plaintext record decrypts under the candidate key. */
  | { kind: "decryptable"; encryptedRows: number }
  /** At least one record fails to decrypt under the candidate key. */
  | { kind: "undecryptable"; encryptedRows: number; failures: number }
  /** The store could not be inspected (non-file location, bad schema, IO). */
  | { kind: "unknown"; detail: string };

const PLAINTEXT_TAG = "packfile";

interface StoreRow {
  id: unknown;
  idx: unknown;
  host: unknown;
  tag: unknown;
  version: unknown;
  data: unknown;
  cek: unknown;
  dataType: unknown;
  cekType: unknown;
}

function asNonNegativeInt(value: unknown): number | undefined {
  const n = typeof value === "bigint" ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0
    ? n
    : undefined;
}

/** Decode one `store` row's `data`/`cek` columns into `EncryptedData`. */
function rowEncryptedData(row: StoreRow): EncryptedData | undefined {
  if (row.dataType === "blob") {
    if (row.cekType !== "blob") return undefined;
    if (!(row.data instanceof Uint8Array) || !(row.cek instanceof Uint8Array)) {
      return undefined;
    }
    try {
      return unpackEncryptedData({ data: row.data, cek: row.cek });
    } catch {
      return undefined;
    }
  }
  if (row.dataType === "text") {
    if (row.cekType !== "text") return undefined;
    if (typeof row.data !== "string" || typeof row.cek !== "string") {
      return undefined;
    }
    return { raw: row.data, cek: row.cek };
  }
  return undefined;
}

/** Whether one non-plaintext `store` row decrypts under `key`. */
function rowDecrypts(row: StoreRow, key: AtuinKey): boolean {
  const encrypted = rowEncryptedData(row);
  const idx = asNonNegativeInt(row.idx);
  if (
    encrypted === undefined ||
    idx === undefined ||
    typeof row.id !== "string" ||
    typeof row.host !== "string" ||
    typeof row.version !== "string" ||
    typeof row.tag !== "string"
  ) {
    return false;
  }
  try {
    const assertion = recordImplicitAssertion({
      id: row.id,
      idx,
      version: row.version,
      tag: row.tag,
      host: row.host,
    });
    decryptSync(encrypted, key, assertion);
    return true;
  } catch {
    return false;
  }
}

/**
 * Inspect `records.db` at `location` and classify how its encrypted rows
 * relate to `key`. Read-only; never mutates the store.
 */
export function checkResidualRecords(
  location: AtuinDbLocation,
  key: AtuinKey,
  deps: ResidualRecordsDeps,
): ResidualRecordsResult {
  if (location.kind !== "file") {
    return {
      kind: "unknown",
      detail: `${location.kind} records store cannot be inspected`,
    };
  }
  const path = location.path;
  if (!deps.exists(path)) {
    return { kind: "absent" };
  }

  let db: SqliteReader;
  try {
    db = deps.openSqlite(path);
  } catch (error) {
    return {
      kind: "unknown",
      detail: `could not open records store: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  try {
    const verdict = verifyPinnedSchema("records", db);
    if (verdict.state !== "compatible") {
      return {
        kind: "unknown",
        detail: `records store schema is ${verdict.state}${
          verdict.detail !== undefined ? ` (${verdict.detail})` : ""
        } — cannot prove residual records are safe`,
      };
    }

    const rows = db.all(
      `SELECT id, idx, host, tag, version, data, cek,
              typeof(data) AS "dataType", typeof(cek) AS "cekType"
       FROM store`,
    ) as unknown as StoreRow[];

    let encryptedRows = 0;
    let failures = 0;
    for (const row of rows) {
      if (row.tag === PLAINTEXT_TAG) continue;
      encryptedRows++;
      if (!rowDecrypts(row, key)) failures++;
    }

    if (encryptedRows === 0) {
      return { kind: "clear", encryptedRows: 0 };
    }
    return failures === 0
      ? { kind: "decryptable", encryptedRows }
      : { kind: "undecryptable", encryptedRows, failures };
  } catch (error) {
    return {
      kind: "unknown",
      detail: `could not inspect records store: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  } finally {
    db.close();
  }
}
