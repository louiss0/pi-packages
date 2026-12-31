/**
 * Test builders for Atuin 18.30.x packfile blobs — the encode side of
 * `crates/atuin-client/src/packfile/record.rs` (`write_record`,
 * `write_encrypted_data`, `PackManifestRecordView::pack_records`).
 *
 * These helpers deliberately construct the wire bytes independently of the
 * decoder under test (`shared/packfile/blob.ts`), so a format drift on either
 * side fails the round-trip tests.
 */

import { zstdCompressSync } from "node:zlib";

import { encryptSync } from "../shared/crypto/envelope";
import type { AtuinKey } from "../shared/crypto/key";
import { RmpWriter } from "../shared/rmp";
import { uuidHyphenated } from "../shared/uuid";

const utf8 = new TextEncoder();

/** Hyphenated/simple UUID text -> the 16 raw bytes upstream `Uuid::into_bytes` writes. */
export function uuidToBytes(uuid: string): Uint8Array {
  const parsed = uuidHyphenated(uuid);
  if (parsed === undefined) {
    throw new Error(`not a UUID: ${uuid}`);
  }
  const compact = parsed.replaceAll("-", "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = Number.parseInt(compact.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** One decrypted history record as it appears inside the compressed blob. */
export interface BlobRecordFields {
  id: string;
  idx: number;
  hostId: string;
  timestampNs: bigint;
  version: string;
  tag: string;
  /** The record's decrypted payload bytes (`Record<DecryptedData>`). */
  payload: Uint8Array;
}

/** The manifest record a blob belongs to (drives the PackIA assertion). */
export interface BlobManifestRef {
  id: string;
  idx: number;
  version: string;
  hostId: string;
  /** Always `"packfile"` for real manifests. */
  tag: string;
}

/**
 * Upstream `PackIA` serialized with serde_json — field order is frozen:
 * `manifest_id`, `manifest_idx`, `manifest_version`, `host`, `tag`.
 * Built independently of `shared/packfile/blob.ts` on purpose.
 */
export function packIaJson(manifest: BlobManifestRef): string {
  return (
    `{"manifest_id":${JSON.stringify(manifest.id)},` +
    `"manifest_idx":${manifest.idx},` +
    `"manifest_version":${JSON.stringify(manifest.version)},` +
    `"host":${JSON.stringify(manifest.hostId)},` +
    `"tag":${JSON.stringify(manifest.tag)}}`
  );
}

/**
 * Mirror of upstream `write_record`: uuid bin, u64 idx, host uuid bin,
 * vestigial empty host-name str, u64 timestamp, version str, tag str,
 * payload bin.
 */
function writeBlobRecord(w: RmpWriter, record: BlobRecordFields): void {
  w.bin(uuidToBytes(record.id));
  w.u64(BigInt(record.idx));
  w.bin(uuidToBytes(record.hostId));
  w.str(""); // TODO(ATU-589) vestigial Host::_name
  w.u64(record.timestampNs);
  w.str(record.version);
  w.str(record.tag);
  w.bin(record.payload);
}

/**
 * Build a complete packfile blob exactly as
 * `PackManifestRecordView::pack_records` + `upload_packfile` produce it:
 * msgpack array of decrypted records -> zstd -> `encrypt_sync` under the
 * PackIA implicit assertion -> msgpack `{raw, cek}` envelope.
 */
export function buildPackBlob(
  records: readonly BlobRecordFields[],
  key: AtuinKey,
  manifest: BlobManifestRef,
): Uint8Array {
  const inner = new RmpWriter();
  inner.arrayLen(records.length);
  for (const record of records) writeBlobRecord(inner, record);

  const compressed = zstdCompressSync(Buffer.from(inner.toBytes()));

  const encrypted = encryptSync(
    new Uint8Array(compressed),
    key,
    packIaJson(manifest),
  );

  const envelope = new RmpWriter();
  envelope.str(encrypted.raw);
  envelope.str(encrypted.cek);
  return envelope.toBytes();
}

/** `"001" + serde_json(PackManifestDataV1)` — the plaintext manifest body. */
export function manifestBody(opts: {
  hostId: string;
  tag: string;
  startIdx: number | bigint;
  endIdx: number | bigint;
}): string {
  // serde field order is host, tag, start_idx, end_idx; u64 prints as a
  // bare JSON number (bigint-safe — JSON.stringify cannot take bigint).
  const num = (v: number | bigint): string =>
    typeof v === "bigint" ? v.toString(10) : String(v);
  return (
    "001" +
    `{"host":${JSON.stringify(opts.hostId)},` +
    `"tag":${JSON.stringify(opts.tag)},` +
    `"start_idx":${num(opts.startIdx)},` +
    `"end_idx":${num(opts.endIdx)}}`
  );
}

/** UTF-8 payload bytes for a synthetic history record body. */
export function blobPayload(text: string): Uint8Array {
  return utf8.encode(text);
}
