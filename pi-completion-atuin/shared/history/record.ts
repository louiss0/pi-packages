/**
 * Port of the Atuin 18.30.x history record wire format
 * (`crates/atuin-client/src/history.rs` `History::encode_record` and
 * `crates/atuin-client/src/store.rs` `HistoryRecord::serialize`).
 *
 * A stored history record's decrypted payload is:
 *
 *   u8(0)                    -- HistoryRecord::Create tag (strict write_u8)
 *   bin(history_record_bytes) -- write_bin of the encoded History
 *
 * and `history_record_bytes` is the V2 (`Version::LATEST`) encoding:
 *
 *   u16(2)             -- strict write_u16 version marker
 *   array(13)          -- LATEST_SERIALIZED_FIELDS
 *   str  id            -- HistoryId Display = simple (hyphen-less) UUID
 *   u64   timestamp    -- unix nanoseconds, strict write_u64
 *   sint  duration     -- nanoseconds
 *   sint  exit         -- process exit code (-1 = unknown sentinel)
 *   str   command
 *   str   cwd
 *   str   session
 *   str   cmd_origin   -- "host:user"
 *   opt   deleted_at   -- u64 unix nanos or nil
 *   str   author       -- always present (defaults to the cmd_origin user)
 *   opt   intent       -- str or nil
 *   opt   shell        -- str or nil
 *   opt   author_kind  -- uint8 (1 = user, 2 = agent) or nil
 *
 * The `store` table's `version` column carries `"v2"`
 * (`Version::LATEST.name()`); `tag` is `"history"`.
 */

import { RmpReader, RmpWriter } from "../rmp";
import { uuidHyphenated } from "../uuid";

/** `RecordTag::History.as_str()` — the `store.tag` value. */
export const HISTORY_RECORD_TAG = "history";
/** `Version::LATEST.name()` — the `store.version` value for new records. */
export const HISTORY_RECORD_VERSION = "v2";
/** `AuthorKind::User.as_u8()` — written for user-executed commands. */
export const AUTHOR_KIND_USER = 1;
/** `AuthorKind::Agent.as_u8()` — reserved for agent tool executions. */
export const AUTHOR_KIND_AGENT = 2;

/** Field values for one `HistoryRecord::Create` payload. */
export interface HistoryRecordFields {
  /** History id, simple (hyphen-less) UUID — `HistoryId` Display form. */
  id: string;
  /** Command start time, unix nanoseconds. */
  timestampNs: bigint;
  /** Elapsed nanoseconds. */
  durationNs: bigint;
  /** Exit code; `-1` is the upstream unknown-exit sentinel. */
  exit: number;
  /** Final stored command text (post storage-filter normalization). */
  command: string;
  cwd: string;
  session: string;
  /** `CmdOrigin` display form: `"host:user"`. */
  cmdOrigin: string;
  /** Always present upstream; defaults to the cmd_origin user. */
  author: string;
  intent?: string | undefined;
  /** Unix nanoseconds; only set for soft-deleted rows. */
  deletedAtNs?: bigint | undefined;
  shell?: string | undefined;
  /** 1 = user, 2 = agent (`AuthorKind::as_u8`). */
  authorKind?: number | undefined;
}

/**
 * `History::encode_record` at `Version::LATEST` (V2, 13 fields).
 * Returns the raw msgpack bytes that `write_bin` wraps.
 */
export function encodeHistoryRecordV2(fields: HistoryRecordFields): Uint8Array {
  const w = new RmpWriter();
  // Strict write_u16 — the version is a fixed-width marker, not a fixint.
  w.u16(2);
  w.arrayLen(13);
  w.str(fields.id);
  w.u64(fields.timestampNs);
  w.sint(fields.durationNs);
  w.sint(BigInt(fields.exit));
  w.str(fields.command);
  w.str(fields.cwd);
  w.str(fields.session);
  w.str(fields.cmdOrigin);
  w.optional(fields.deletedAtNs, (writer, v) => writer.u64(v));
  w.str(fields.author);
  w.optional(fields.intent, (writer, v) => writer.str(v));
  w.optional(fields.shell, (writer, v) => writer.str(v));
  w.optional(fields.authorKind, (writer, v) => writer.uint8(v));
  return w.toBytes();
}

/**
 * `HistoryRecord::Create(history).serialize()` — the decrypted `data`
 * payload stored inside the encrypted record envelope:
 * `write_u8(0)` (strict) followed by `write_bin(encoded_history)`.
 */
export function serializeHistoryCreateRecord(
  fields: HistoryRecordFields,
): Uint8Array {
  const w = new RmpWriter();
  w.u8(0);
  w.bin(encodeHistoryRecordV2(fields));
  return w.toBytes();
}

/**
 * `HistoryRecord::Delete(id).serialize()` — `write_u8(1)` (strict) followed
 * by `write_str` of the simple (hyphen-less) history id.
 */
export function serializeHistoryDeleteRecord(historyId: string): Uint8Array {
  const w = new RmpWriter();
  w.u8(1);
  w.str(historyId);
  return w.toBytes();
}

// ---------------------------------------------------------------------------
// Decode — `HistoryRecord::deserialize` + `History::decode_record`
// ---------------------------------------------------------------------------

/** History format versions upstream `Version` accepts in records. */
export type HistoryRecordVersion = "v0" | "v1" | "v2";

const HISTORY_VERSIONS: Record<HistoryRecordVersion, number> = {
  v0: 0,
  v1: 1,
  v2: 2,
};

/** `Version::min_fields`/`max_fields` per upstream history.rs. */
const VERSION_FIELDS: Record<
  HistoryRecordVersion,
  { min: number; max: number | undefined }
> = {
  v0: { min: 9, max: 9 },
  v1: { min: 10, max: 11 },
  v2: { min: 12, max: undefined },
};

/** V2 field number of `author_kind` (fields are 1-based upstream). */
const V2_AUTHOR_KIND_FIELD_NUMBER = 13;

/** A decoded `HistoryRecord::Create` payload (post-decrypt bytes). */
export interface DecodedHistoryEntry {
  /** Simple (hyphen-less) UUID — `HistoryId` Display form. */
  id: string;
  timestampNs: bigint;
  durationNs: bigint;
  /** Exit code as a safe integer (`-1` = unknown sentinel). */
  exit: number;
  command: string;
  cwd: string;
  session: string;
  /** `CmdOrigin` display form: `"host:user"`. */
  cmdOrigin: string;
  /** Unix nanoseconds; set for soft-deleted rows. */
  deletedAtNs?: bigint | undefined;
  /** Resolved like upstream: explicit value or the cmd_origin user. */
  author: string;
  intent?: string | undefined;
  shell?: string | undefined;
  /** 1 = user, 2 = agent; `undefined` = unstated/unknown. */
  authorKind?: number | undefined;
}

/** `HistoryRecord` decode result — upstream enum mirror. */
export type DecodedHistoryRecord =
  | { kind: "create"; entry: DecodedHistoryEntry }
  | { kind: "delete"; historyId: string };

function decodeError(message: string): Error {
  return new Error(`invalid history record payload: ${message}`);
}

function readOptionalStr(reader: RmpReader): string | undefined {
  if (reader.peekNil()) {
    reader.readNil();
    return undefined;
  }
  return reader.readStr();
}

function readOptionalU64(reader: RmpReader): bigint | undefined {
  if (reader.peekNil()) {
    reader.readNil();
    return undefined;
  }
  return reader.readUint();
}

/** `CmdOrigin::user()`: text after the first `:`, `""` when absent. */
function cmdOriginUser(cmdOrigin: string): string {
  const sep = cmdOrigin.indexOf(":");
  return sep === -1 ? "" : cmdOrigin.slice(sep + 1);
}

function toSafeInt(value: bigint, field: string): number {
  if (
    value > BigInt(Number.MAX_SAFE_INTEGER) ||
    value < BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    throw decodeError(`${field} is outside the safe integer range`);
  }
  return Number(value);
}

/**
 * `History::decode_record` for `v0`/`v1`/`v2`. `version` is the record
 * store's `version` column (`"v0"`..`"v2"`); the payload's leading u16 must
 * match it. Field-count rules mirror upstream `min_fields`/`max_fields`;
 * V2 tolerates appended fields (no trailing-bytes check), older versions
 * reject them.
 */
export function decodeHistoryEntry(
  bytes: Uint8Array,
  version: string,
): DecodedHistoryEntry {
  const versionKey = version as HistoryRecordVersion;
  const expected = HISTORY_VERSIONS[versionKey];
  if (expected === undefined) {
    throw decodeError(`unknown history version ${JSON.stringify(version)}`);
  }
  const rules = VERSION_FIELDS[versionKey];

  const reader = new RmpReader(bytes);
  const realVersion = toSafeInt(reader.readUint(), "version");
  if (realVersion !== expected) {
    throw decodeError(
      `version mismatch: record is v${realVersion}, expected ${version}`,
    );
  }

  const nfields = reader.readArrayLen();
  if (nfields < rules.min || (rules.max !== undefined && nfields > rules.max)) {
    throw decodeError(
      `unexpected field count ${nfields} for history version ${version}`,
    );
  }

  const id = reader.readStr();
  if (uuidHyphenated(id) === undefined) {
    throw decodeError("history id is not a UUID");
  }
  const timestampNs = reader.readUint();
  const durationNs = reader.readInt();
  const exit = toSafeInt(reader.readInt(), "exit");

  const command = reader.readStr();
  const cwd = reader.readStr();
  const session = reader.readStr();
  const cmdOrigin = reader.readStr();
  const deletedAtNs = readOptionalU64(reader);

  const author = versionKey === "v0" ? undefined : readOptionalStr(reader);
  const intent =
    versionKey === "v0" || (versionKey === "v1" && nfields <= rules.min)
      ? undefined
      : readOptionalStr(reader);
  const shell = versionKey === "v2" ? readOptionalStr(reader) : undefined;
  const authorKind =
    versionKey === "v2" && nfields >= V2_AUTHOR_KIND_FIELD_NUMBER
      ? (() => {
          if (reader.peekNil()) {
            reader.readNil();
            return undefined;
          }
          const kind = toSafeInt(reader.readInt(), "author_kind");
          return kind === 1 || kind === 2 ? kind : undefined;
        })()
      : undefined;

  if (versionKey !== "v2" && !reader.atEnd) {
    throw decodeError("trailing bytes after history fields");
  }

  return {
    id,
    timestampNs,
    durationNs,
    exit,
    command,
    cwd,
    session,
    cmdOrigin,
    ...(deletedAtNs !== undefined ? { deletedAtNs } : {}),
    author: author ?? cmdOriginUser(cmdOrigin),
    ...(intent !== undefined ? { intent } : {}),
    ...(shell !== undefined ? { shell } : {}),
    ...(authorKind !== undefined ? { authorKind } : {}),
  };
}

/**
 * `HistoryRecord::deserialize`: `u8` record kind then the payload —
 * `bin(history_bytes)` for `Create`, `str(history_id)` for `Delete`.
 * Throws on malformed input (callers skip undecodable records like
 * upstream `HistoryStore::decode`).
 */
export function decodeHistoryRecord(
  payload: Uint8Array,
  version: string,
): DecodedHistoryRecord {
  const reader = new RmpReader(payload);
  const kind = toSafeInt(reader.readUint(), "record kind");
  if (kind === 0) {
    const entry = decodeHistoryEntry(reader.readBin(), version);
    return { kind: "create", entry };
  }
  if (kind === 1) {
    const historyId = reader.readStr();
    if (!reader.atEnd) {
      throw decodeError("trailing bytes after delete id");
    }
    if (uuidHyphenated(historyId) === undefined) {
      throw decodeError("delete id is not a UUID");
    }
    return { kind: "delete", historyId };
  }
  throw decodeError(`unknown HistoryRecord type ${kind}`);
}
