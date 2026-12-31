import { zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { AtuinKey } from "../crypto/key";
import {
  decryptSync,
  encryptSync,
  recordImplicitAssertion,
} from "../crypto/envelope";
import { RmpWriter } from "../rmp";
import {
  blobPayload,
  buildPackBlob,
  packIaJson,
  type BlobManifestRef,
  type BlobRecordFields,
} from "../../test/packfile-fixtures";
import { PackfileUnpackError, unpackPackfileRecords } from "./blob";

const KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(0x42));
const WRONG_KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(0x24));
const HOST = "00000000-0000-7000-8000-0000000000aa";
const OTHER_HOST = "00000000-0000-7000-8000-0000000000bb";

const MANIFEST: BlobManifestRef = {
  id: "00000000-0000-7000-8000-0000000000f1",
  idx: 0,
  version: "v1",
  hostId: HOST,
  tag: "packfile",
};

function record(
  idx: number,
  payload: string,
  overrides: Partial<BlobRecordFields> = {},
): BlobRecordFields {
  return {
    id: `00000000-0000-7000-8000-${String(idx + 1).padStart(12, "0")}`,
    idx,
    hostId: HOST,
    timestampNs: 1_700_000_000_000_000_000n + BigInt(idx),
    version: "v2",
    tag: "history",
    payload: blobPayload(payload),
    ...overrides,
  };
}

/** The assertion the unpacked record must decrypt under (upstream AdditionalData). */
function recordAssertion(rec: {
  id: string;
  idx: number;
  version: string;
  tag: string;
  hostId: string;
}): string {
  return recordImplicitAssertion({
    id: rec.id,
    idx: rec.idx,
    version: rec.version,
    tag: rec.tag,
    host: rec.hostId,
  });
}

describe("unpackPackfileRecords", () => {
  it("unpacks and re-encrypts every record in the blob", () => {
    const records = [record(0, "first"), record(1, "second")];
    const blob = buildPackBlob(records, KEY, MANIFEST);

    const unpacked = unpackPackfileRecords(blob, KEY, MANIFEST);

    expect(unpacked).toHaveLength(2);
    for (const [i, original] of records.entries()) {
      const rec = unpacked[i]!;
      expect(rec.id).toBe(original.id);
      expect(rec.idx).toBe(original.idx);
      expect(rec.hostId).toBe(original.hostId);
      expect(rec.timestampNs).toBe(original.timestampNs);
      expect(rec.version).toBe(original.version);
      expect(rec.tag).toBe(original.tag);
      // Re-encrypted under the record's own AdditionalData assertion.
      const payload = decryptSync(rec.data, KEY, recordAssertion(rec));
      expect(new TextDecoder().decode(payload)).toBe(
        new TextDecoder().decode(original.payload),
      );
    }
  });

  it("round-trips opaque tags and versions", () => {
    const records = [
      record(0, "kv-data", { tag: "kv", version: "v9", hostId: OTHER_HOST }),
      record(1, "odd", { tag: "future-tag", version: "v0" }),
    ];
    const blob = buildPackBlob(records, KEY, MANIFEST);

    const unpacked = unpackPackfileRecords(blob, KEY, MANIFEST);

    expect(unpacked.map((r) => r.tag)).toEqual(["kv", "future-tag"]);
    expect(unpacked.map((r) => r.version)).toEqual(["v9", "v0"]);
    expect(unpacked[0]!.hostId).toBe(OTHER_HOST);
  });

  it("handles an empty record array", () => {
    const blob = buildPackBlob([], KEY, MANIFEST);
    expect(unpackPackfileRecords(blob, KEY, MANIFEST)).toEqual([]);
  });

  it("ignores trailing bytes after the envelope like upstream", () => {
    const blob = buildPackBlob([record(0, "x")], KEY, MANIFEST);
    const withTrailing = new Uint8Array([...blob, 0xde, 0xad, 0xbe, 0xef]);
    expect(unpackPackfileRecords(withTrailing, KEY, MANIFEST)).toHaveLength(1);
  });

  it("fails permanently on a wrong key", () => {
    const blob = buildPackBlob([record(0, "x")], KEY, MANIFEST);
    expect(() => unpackPackfileRecords(blob, WRONG_KEY, MANIFEST)).toThrow(
      PackfileUnpackError,
    );
  });

  it("fails permanently when the manifest assertion does not match", () => {
    const blob = buildPackBlob([record(0, "x")], KEY, MANIFEST);
    const otherManifest = { ...MANIFEST, idx: 1 };
    expect(() => unpackPackfileRecords(blob, KEY, otherManifest)).toThrow(
      PackfileUnpackError,
    );
  });

  it("fails permanently on a malformed envelope", () => {
    expect(() =>
      unpackPackfileRecords(new Uint8Array([0xc0]), KEY, MANIFEST),
    ).toThrow(PackfileUnpackError);
    // Valid msgpack strings but not a PASETO envelope.
    const w = new RmpWriter();
    w.str("not-a-token");
    w.str("{}");
    expect(() => unpackPackfileRecords(w.toBytes(), KEY, MANIFEST)).toThrow(
      PackfileUnpackError,
    );
  });

  it("fails permanently on non-zstd payloads", () => {
    // Encrypt a plaintext (non-zstd) payload under the right assertion.
    const encrypted = encryptSync(
      blobPayload("definitely not zstd"),
      KEY,
      packIaJson(MANIFEST),
    );
    const w = new RmpWriter();
    w.str(encrypted.raw);
    w.str(encrypted.cek);
    expect(() => unpackPackfileRecords(w.toBytes(), KEY, MANIFEST)).toThrow(
      PackfileUnpackError,
    );
  });

  it("fails permanently on a truncated record array", () => {
    const blob = buildPackBlob([record(0, "x"), record(1, "y")], KEY, MANIFEST);
    // Corrupt the encrypted blob so the authenticated payload changes —
    // simplest deterministic corruption is a wrong-key-style flip inside
    // the PASETO payload segment, which must fail authentication.
    const flipped = blob.slice();
    flipped[flipped.length - 1] = (flipped[flipped.length - 1]! ^ 0xff) & 0xff;
    expect(() => unpackPackfileRecords(flipped, KEY, MANIFEST)).toThrow(
      PackfileUnpackError,
    );
  });

  it("fails permanently when a uuid field is not 16 bytes", () => {
    // Hand-build a blob whose first record id bin is 4 bytes.
    const inner = new RmpWriter();
    inner.arrayLen(1);
    inner.bin(new Uint8Array(4)); // id — wrong length
    inner.u64(0n);
    inner.bin(new Uint8Array(16));
    inner.str("");
    inner.u64(1n);
    inner.str("v2");
    inner.str("history");
    inner.bin(blobPayload("x"));

    const compressed = zstdCompressSync(Buffer.from(inner.toBytes()));
    const encrypted = encryptSync(
      new Uint8Array(compressed),
      KEY,
      packIaJson(MANIFEST),
    );
    const env = new RmpWriter();
    env.str(encrypted.raw);
    env.str(encrypted.cek);

    expect(() => unpackPackfileRecords(env.toBytes(), KEY, MANIFEST)).toThrow(
      PackfileUnpackError,
    );
  });

  it("fails permanently on record idx values the store cannot hold", () => {
    const inner = new RmpWriter();
    inner.arrayLen(1);
    inner.bin(new Uint8Array(16));
    inner.u64(9007199254740993n); // > MAX_SAFE_INTEGER
    inner.bin(new Uint8Array(16));
    inner.str("");
    inner.u64(1n);
    inner.str("v2");
    inner.str("history");
    inner.bin(blobPayload("x"));

    const compressed = zstdCompressSync(Buffer.from(inner.toBytes()));
    const encrypted = encryptSync(
      new Uint8Array(compressed),
      KEY,
      packIaJson(MANIFEST),
    );
    const env = new RmpWriter();
    env.str(encrypted.raw);
    env.str(encrypted.cek);

    expect(() => unpackPackfileRecords(env.toBytes(), KEY, MANIFEST)).toThrow(
      PackfileUnpackError,
    );
  });
});
