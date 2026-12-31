/**
 * Packfile packing — the TypeScript mirror of upstream
 * `PackManifestRecordView::pack_records` + `load_encrypted_packed_records`
 * (`crates/atuin-client/src/packfile/record.rs` at 18.30.x) and the
 * packfile branch of `Keyed::sync_upload` (`sync-mod.rs`).
 *
 * For one local `packfile` manifest record this module:
 *
 * 1. Parses the manifest body (`PackManifestData::parse`) — a malformed
 *    manifest fails the whole pack, which fails the sync closed rather
 *    than uploading a corrupt blob.
 * 2. Loads the covered records from the local store — upstream queries the
 *    `(manifest host, History)` series over the manifest's inclusive
 *    `start_idx..=end_idx` range and keeps whatever is present.
 * 3. Decrypts each covered record under its own `AdditionalData`
 *    assertion, writes the msgpack record array, zstd-compresses it at
 *    upstream's level 12, encrypts the result under the manifest's `PackIA`
 *    implicit assertion, and frames it as the msgpack `{raw, cek}`
 *    envelope — byte-for-byte the format `unpackPackfileRecords` reads.
 *
 * The extension never creates manifests itself (`packer::try_pack` is an
 * upstream compaction concern); it only packs manifests other Atuin
 * components already wrote into `records.db`.
 */

import { constants as zlibConstants, zstdCompressSync } from "node:zlib";

import type { AtuinKey } from "../crypto/key";
import {
  decryptSync,
  encryptSync,
  recordImplicitAssertion,
} from "../crypto/envelope";
import { HISTORY_RECORD_TAG } from "../history/record";
import type { RecordsStore, StoredRecord } from "../records/store";
import { RmpWriter } from "../rmp";
import { uuidBytes } from "../uuid";
import { packfileImplicitAssertion, type PackfileManifestRef } from "./blob";
import {
  type PackManifestRecord,
  type ParsedPackManifest,
  parsePackManifest,
} from "./manifest";

/** Upstream `PackError`/`PackingError` — pack-side codec failures. */
export class PackfilePackError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PackfilePackError";
  }
}

/** Upstream `PackedPackfile`: manifest id, covered record ids, blob bytes. */
export interface PackedPackfile {
  manifestId: string;
  recordIds: string[];
  blob: Uint8Array;
}

/**
 * A `packfile` record in wire/store form — everything manifest parsing
 * (`PackManifestRecord`) and the `PackIA` assertion (`PackfileManifestRef`)
 * need. A `StoredRecord`/`SyncRecord` qualifies.
 */
export type PackableManifest = PackManifestRecord & PackfileManifestRef;

/** Upstream `PackManifestRecordView::ZSTD_ENCODING_LEVEL`. */
const ZSTD_ENCODING_LEVEL = 12;

/** Local `idx` values are safe integers — the bound for range arithmetic. */
const MAX_SAFE_IDX = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Upstream `load_encrypted_packed_records`: the local `(manifest host,
 * History)` records inside the covered range, in idx order. Like upstream,
 * the series tag is hardcoded to `History` — the manifest body's `tag`
 * field is informational (every manifest upstream writes covers history).
 *
 * `store.next` takes `number` bounds while the manifest range is u64: a
 * `start_idx` beyond the safe-integer domain can cover no local record
 * (their `idx` values are all smaller), and an `end` beyond it admits every
 * local `idx`, so clamping preserves the upstream result exactly.
 */
function coveredRecords(
  store: RecordsStore,
  hostId: string,
  manifest: ParsedPackManifest,
): StoredRecord[] {
  if (manifest.startIdx > MAX_SAFE_IDX) return [];
  const from = Number(manifest.startIdx);
  const limit =
    manifest.recordCount > MAX_SAFE_IDX
      ? Number.MAX_SAFE_INTEGER
      : Number(manifest.recordCount);
  const end =
    manifest.endIdxExclusive > MAX_SAFE_IDX + 1n
      ? Number.MAX_SAFE_INTEGER + 1
      : Number(manifest.endIdxExclusive);
  return store
    .next({ hostId, tag: HISTORY_RECORD_TAG }, from, limit)
    .filter((record) => record.idx < end);
}

function uuidField(value: string): Uint8Array {
  const bytes = uuidBytes(value);
  if (bytes === undefined) {
    throw new PackfilePackError(
      `record id ${JSON.stringify(value)} is not a UUID`,
    );
  }
  return bytes;
}

/**
 * Mirror of upstream `write_record`: uuid bin, strict u64 idx, host uuid
 * bin, the vestigial empty host-name str (ATU-589), strict u64 timestamp,
 * version str, tag str, payload bin. Field order is part of the wire
 * format — identical to `writeBlobRecord` in `test/packfile-fixtures.ts`.
 */
function writePackedRecord(
  writer: RmpWriter,
  record: StoredRecord,
  payload: Uint8Array,
): void {
  writer.bin(uuidField(record.id));
  writer.u64(BigInt(record.idx));
  writer.bin(uuidField(record.hostId));
  writer.str(""); // TODO(ATU-589): vestigial `Host::_name` serialization.
  writer.u64(record.timestampNs);
  writer.str(record.version);
  writer.str(record.tag);
  writer.bin(payload);
}

/**
 * Upstream `pack_records`: decrypt each covered record, encode the msgpack
 * record array, zstd-compress at level 12, encrypt under the manifest's
 * `PackIA` implicit assertion, and frame as msgpack `{raw, cek}`.
 */
function packBlob(
  covered: readonly StoredRecord[],
  key: AtuinKey,
  manifest: PackableManifest,
): Uint8Array {
  const inner = new RmpWriter();
  inner.arrayLen(covered.length);
  for (const record of covered) {
    // `Record::decrypt` under the record's own `AdditionalData` assertion.
    const payload = decryptSync(
      record.data,
      key,
      recordImplicitAssertion({
        id: record.id,
        idx: record.idx,
        version: record.version,
        tag: record.tag,
        host: record.hostId,
      }),
    );
    writePackedRecord(inner, record, payload);
  }

  const compressed = zstdCompressSync(Buffer.from(inner.toBytes()), {
    params: {
      [zlibConstants.ZSTD_c_compressionLevel]: ZSTD_ENCODING_LEVEL,
    },
  });

  const encrypted = encryptSync(
    new Uint8Array(compressed),
    key,
    packfileImplicitAssertion(manifest),
  );

  // `write_encrypted_data`: two consecutive msgpack strings, no map.
  const envelope = new RmpWriter();
  envelope.str(encrypted.raw);
  envelope.str(encrypted.cek);
  return envelope.toBytes();
}

/**
 * Upstream `PackManifestRecordView::new` + `pack_records` for one manifest
 * record: parse, load the covered records, and produce the blob plus the
 * covered record ids the upload request reports. Manifest parse failures
 * propagate as `PackManifestError`; store and codec failures propagate
 * (wrapped in `PackfilePackError` where upstream has `PackError`) — every
 * failure aborts the sync rather than uploading a corrupt blob.
 */
export function packManifestRecord(
  manifest: PackableManifest,
  store: RecordsStore,
  key: AtuinKey,
): PackedPackfile {
  const parsed = parsePackManifest(manifest);
  const covered = coveredRecords(store, manifest.hostId, parsed);
  const recordIds = covered.map((record) => record.id);

  let blob: Uint8Array;
  try {
    blob = packBlob(covered, key, manifest);
  } catch (error) {
    if (error instanceof PackfilePackError) throw error;
    throw new PackfilePackError(
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }

  return { manifestId: manifest.id, recordIds, blob };
}
