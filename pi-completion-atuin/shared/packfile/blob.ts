/**
 * Packfile blob unpacking — the TypeScript mirror of upstream
 * `PackManifestRecordView::unpack_records`
 * (`crates/atuin-client/src/packfile/record.rs` at 18.30.x).
 *
 * The blob served by the presigned URL is a msgpack stream of two strings —
 * the `EncryptedData {raw, cek}` envelope — holding a PASETO v4.local token
 * that decrypts (under the manifest's `PackIA` implicit assertion) to a
 * zstd-compressed msgpack array of decrypted records. Each record is then
 * re-encrypted under its own `AdditionalData` assertion, exactly like
 * upstream `Record::encrypt`, so the result drops straight into
 * `RecordsStore::push_batch`.
 *
 * Every failure is permanent: a blob that cannot be authenticated,
 * decompressed, or decoded can never become downloadable.
 */

import { zstdDecompressSync } from "node:zlib";

import type { AtuinKey } from "../crypto/key";
import {
  decryptSync,
  encryptSync,
  recordImplicitAssertion,
  type EncryptedData,
} from "../crypto/envelope";
import type { StoredRecord } from "../records/store";
import { RmpReader } from "../rmp";

/** Upstream `UnpackError` — blob decode/decrypt/decompress failures. */
export class PackfileUnpackError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PackfileUnpackError";
  }
}

/**
 * The manifest record fields the `PackIA` implicit assertion binds —
 * upstream `PackManifestRecordView::ia`. A `SyncRecord` qualifies.
 */
export interface PackfileManifestRef {
  id: string;
  idx: number;
  version: string;
  hostId: string;
  tag: string;
}

/**
 * Upstream `PackIA` serialized with serde_json — field order is frozen
 * (`manifest_id`, `manifest_idx`, `manifest_version`, `host`, `tag`),
 * matching the pinned upstream serialization test. Shared by the unpack
 * path (`unpack_records`) and the pack path (`pack_records`), which seals
 * and opens blobs under the same assertion.
 */
export function packfileImplicitAssertion(
  manifest: PackfileManifestRef,
): string {
  return (
    `{"manifest_id":${JSON.stringify(manifest.id)},` +
    `"manifest_idx":${manifest.idx},` +
    `"manifest_version":${JSON.stringify(manifest.version)},` +
    `"host":${JSON.stringify(manifest.hostId)},` +
    `"tag":${JSON.stringify(manifest.tag)}}`
  );
}

function uuidFromBytes(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20)}`
  );
}

/** Upstream `read_uuid`: a bin field of exactly 16 bytes. */
function readUuid(reader: RmpReader): string {
  const bytes = reader.readBin();
  if (bytes.length !== 16) {
    throw new PackfileUnpackError(
      `uuid field has ${bytes.length} bytes, expected 16`,
    );
  }
  return uuidFromBytes(bytes);
}

/** Upstream `read_u64` for `idx`: must fit the store's safe-integer idx. */
function readRecordIdx(reader: RmpReader): number {
  const value = reader.readUint();
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new PackfileUnpackError(
      `record idx ${value} exceeds the safe integer range`,
    );
  }
  return Number(value);
}

/**
 * Upstream `read_record`: uuid id, u64 idx, host uuid, the vestigial empty
 * host-name str (consumed, ignored — ATU-589), u64 timestamp, version str,
 * tag str, payload bin. Field order is part of the wire format.
 */
function readBlobRecord(reader: RmpReader, key: AtuinKey): StoredRecord {
  const id = readUuid(reader);
  const idx = readRecordIdx(reader);
  const hostId = readUuid(reader);
  reader.readStr(); // TODO(ATU-589): vestigial `Host::_name` serialization.
  const timestampNs = reader.readUint();
  const version = reader.readStr();
  const tag = reader.readStr();
  const payload = reader.readBin();

  // `Record::encrypt`: re-seal under the record's own AdditionalData.
  const data = encryptSync(
    payload,
    key,
    recordImplicitAssertion({ id, idx, version, tag, host: hostId }),
  );

  return { id, idx, hostId, timestampNs, version, tag, data };
}

/**
 * Upstream `unpack_records`: msgpack `{raw, cek}` envelope -> PASETO+IA
 * decrypt -> zstd decompress -> msgpack record array -> re-encrypt each
 * record. Returns store-ready rows; the caller pushes them.
 */
export function unpackPackfileRecords(
  blob: Uint8Array,
  key: AtuinKey,
  manifest: PackfileManifestRef,
): StoredRecord[] {
  try {
    const envelope = new RmpReader(blob);
    // `read_encrypted_data`: two consecutive msgpack strings, no map.
    const encrypted: EncryptedData = {
      raw: envelope.readStr(),
      cek: envelope.readStr(),
    };

    const compressed = decryptSync(
      encrypted,
      key,
      packfileImplicitAssertion(manifest),
    );

    const decompressed = zstdDecompressSync(compressed);
    const records = new RmpReader(decompressed);
    const count = records.readArrayLen();
    const out: StoredRecord[] = [];
    for (let i = 0; i < count; i++) {
      out.push(readBlobRecord(records, key));
    }
    return out;
  } catch (error) {
    if (error instanceof PackfileUnpackError) throw error;
    throw new PackfileUnpackError(
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
}
