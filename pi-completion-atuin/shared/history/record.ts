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

import { RmpWriter } from "../rmp";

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
