import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  decryptSync,
  encryptSync,
  packEncryptedData,
  recordImplicitAssertion,
} from "../crypto/envelope";
import { AtuinKey } from "../crypto/key";
import { HISTORY_RECORD_TAG } from "../history/record";
import {
  createNodeRecordsStoreDeps,
  openRecordsStore,
  type RecordsStore,
  type StoreRecordInsert,
  type StoredRecord,
} from "../records/store";
import { RmpReader } from "../rmp";
import {
  blobPayload,
  buildPackBlob,
  manifestBody,
  packIaJson,
  type BlobRecordFields,
  type BlobManifestRef,
} from "../../test/packfile-fixtures";
import { unpackPackfileRecords } from "./blob";
import { PackManifestError } from "./manifest";
import { packManifestRecord, PackfilePackError } from "./pack";

const utf8 = new TextEncoder();

const KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(0x42));
const OTHER_KEY = AtuinKey.fromBytes(new Uint8Array(32).fill(0x24));
const HOST = "00000000-0000-7000-8000-0000000000aa";
const OTHER_HOST = "00000000-0000-7000-8000-0000000000bb";

let recordCounter = 0;
function recordId(): string {
  recordCounter += 1;
  return `00000000-0000-7000-8000-${String(recordCounter).padStart(12, "0")}`;
}

let dir: string;
let store: RecordsStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-pack-"));
  store = openRecordsStore(
    join(dir, "records.db"),
    createNodeRecordsStoreDeps(),
  );
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Store fixtures
// ---------------------------------------------------------------------------

function historyFields(
  idx: number,
  overrides: Partial<BlobRecordFields> = {},
): BlobRecordFields {
  return {
    id: recordId(),
    idx,
    hostId: HOST,
    timestampNs: 1_700_000_000_000_000_000n + BigInt(idx),
    version: "v2",
    tag: HISTORY_RECORD_TAG,
    payload: blobPayload(`payload-${idx}`),
    ...overrides,
  };
}

/** Push an encrypted record exactly as upstream `Record::encrypt` + store write. */
function pushRecord(fields: BlobRecordFields, key: AtuinKey = KEY): void {
  const encrypted = encryptSync(
    fields.payload,
    key,
    recordImplicitAssertion({
      id: fields.id,
      idx: fields.idx,
      version: fields.version,
      tag: fields.tag,
      host: fields.hostId,
    }),
  );
  const packed = packEncryptedData(encrypted);
  const row: StoreRecordInsert = {
    id: fields.id,
    idx: fields.idx,
    host: fields.hostId,
    tag: fields.tag,
    timestampNs: fields.timestampNs,
    version: fields.version,
    data: packed.data,
    cek: packed.cek,
  };
  store.pushUnique(row);
}

/** Push a plaintext `packfile` manifest row; returns its store record. */
function pushManifest(
  manifestIdx: number,
  body: string,
  hostId: string = HOST,
): StoredRecord {
  const id = recordId();
  const timestampNs = 1_800_000_000_000_000_000n + BigInt(manifestIdx);
  store.pushUnique({
    id,
    idx: manifestIdx,
    host: hostId,
    tag: "packfile",
    timestampNs,
    version: "v1",
    data: utf8.encode(body),
    cek: utf8.encode(""),
  });
  return {
    id,
    idx: manifestIdx,
    hostId,
    timestampNs,
    version: "v1",
    tag: "packfile",
    data: { raw: body, cek: "" },
  };
}

function manifestFor(
  manifestIdx: number,
  startIdx: number,
  endIdx: number,
  hostId: string = HOST,
): StoredRecord {
  return pushManifest(
    manifestIdx,
    manifestBody({ hostId, tag: HISTORY_RECORD_TAG, startIdx, endIdx }),
    hostId,
  );
}

// ---------------------------------------------------------------------------
// Blob inspection helpers
// ---------------------------------------------------------------------------

/** Decrypt + decompress a pack blob to its inner msgpack record array. */
function decompressedBlob(
  blob: Uint8Array,
  key: AtuinKey,
  manifest: BlobManifestRef,
): Uint8Array {
  const reader = new RmpReader(blob);
  const encrypted = { raw: reader.readStr(), cek: reader.readStr() };
  const compressed = decryptSync(encrypted, key, packIaJson(manifest));
  return zstdDecompressSync(compressed);
}

function decryptedPayload(
  record: {
    id: string;
    idx: number;
    hostId: string;
    version: string;
    tag: string;
    data: { raw: string; cek: string };
  },
  key: AtuinKey,
): Uint8Array {
  return decryptSync(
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
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("packManifestRecord", () => {
  it("packs the covered history records into an unpackable blob", () => {
    const fields = [0, 1, 2].map((i) => historyFields(i));
    for (const f of fields) pushRecord(f);
    const manifest = manifestFor(0, 0, 2);

    const packed = packManifestRecord(manifest, store, KEY);

    expect(packed.manifestId).toBe(manifest.id);
    expect(packed.recordIds).toEqual(fields.map((f) => f.id));

    const unpacked = unpackPackfileRecords(packed.blob, KEY, manifest);
    expect(unpacked.map((r) => r.id)).toEqual(fields.map((f) => f.id));
    expect(unpacked.map((r) => r.idx)).toEqual([0, 1, 2]);
    for (const [i, record] of unpacked.entries()) {
      const expected = fields[i]!;
      expect(record.hostId).toBe(expected.hostId);
      expect(record.timestampNs).toBe(expected.timestampNs);
      expect(record.version).toBe(expected.version);
      expect(record.tag).toBe(expected.tag);
      // Unpack re-encrypts under each record's own assertion; the payload
      // must decrypt back to the original bytes.
      expect(decryptedPayload(record, KEY)).toEqual(expected.payload);
    }
  });

  it("matches the upstream fixture encoder byte-for-byte after decompression", () => {
    const fields = [0, 1, 2, 3].map((i) => historyFields(i));
    for (const f of fields) pushRecord(f);
    const manifest = manifestFor(0, 0, 3);
    const manifestRef: BlobManifestRef = {
      id: manifest.id,
      idx: manifest.idx,
      version: manifest.version,
      hostId: manifest.hostId,
      tag: manifest.tag,
    };

    const packed = packManifestRecord(manifest, store, KEY);
    const ours = decompressedBlob(packed.blob, KEY, manifestRef);

    // The independent fixture encoder produces the same inner msgpack:
    // identical record fields -> identical `write_record` bytes.
    const fixture = buildPackBlob(fields, KEY, manifestRef);
    const theirs = decompressedBlob(fixture, KEY, manifestRef);

    expect([...ours]).toEqual([...theirs]);
  });

  it("frames the blob as a msgpack {raw, cek} PASETO envelope", () => {
    const fields = [historyFields(0)];
    for (const f of fields) pushRecord(f);
    const manifest = manifestFor(0, 0, 0);

    const packed = packManifestRecord(manifest, store, KEY);
    const reader = new RmpReader(packed.blob);
    const raw = reader.readStr();
    const cek = reader.readStr();
    expect(reader.atEnd).toBe(true);
    expect(raw.startsWith("v4.local.")).toBe(true);
    expect(cek.startsWith("{")).toBe(true);
  });

  it("covers only the manifest host's history series inside the range", () => {
    // In-range covered records.
    const covered = [0, 1].map((i) => historyFields(i));
    for (const f of covered) pushRecord(f);
    // Same host, in-range idx, different tag — not covered (upstream loads
    // the History series unconditionally).
    pushRecord(historyFields(0, { tag: "kv", id: recordId() }));
    // Other host, same idx range — not covered.
    pushRecord(historyFields(0, { hostId: OTHER_HOST, id: recordId() }), KEY);
    // Same host+tag, outside the covered range.
    pushRecord(historyFields(5));

    const manifest = manifestFor(0, 0, 1);
    const packed = packManifestRecord(manifest, store, KEY);

    expect(packed.recordIds).toEqual(covered.map((f) => f.id));
    const unpacked = unpackPackfileRecords(packed.blob, KEY, manifest);
    expect(unpacked.map((r) => r.idx)).toEqual([0, 1]);
  });

  it("packs whatever covered records exist when the range has holes", () => {
    // Manifest claims [0, 4] but only idx 0 and 3 exist locally.
    const present = [historyFields(0), historyFields(3)];
    for (const f of present) pushRecord(f);
    const manifest = manifestFor(0, 0, 4);

    const packed = packManifestRecord(manifest, store, KEY);

    expect(packed.recordIds).toEqual(present.map((f) => f.id));
    const unpacked = unpackPackfileRecords(packed.blob, KEY, manifest);
    expect(unpacked.map((r) => r.idx)).toEqual([0, 3]);
  });

  it("produces an empty pack when the covered range has no local records", () => {
    const manifest = manifestFor(0, 10, 12);

    const packed = packManifestRecord(manifest, store, KEY);

    expect(packed.recordIds).toEqual([]);
    const unpacked = unpackPackfileRecords(packed.blob, KEY, manifest);
    expect(unpacked).toEqual([]);
  });

  it("fails when a covered record cannot be decrypted", () => {
    pushRecord(historyFields(0));
    pushRecord(historyFields(1), OTHER_KEY);
    const manifest = manifestFor(0, 0, 1);

    expect(() => packManifestRecord(manifest, store, KEY)).toThrow(
      PackfilePackError,
    );
  });

  it("rejects a malformed manifest body", () => {
    const manifest = pushManifest(0, "001{not json");
    expect(() => packManifestRecord(manifest, store, KEY)).toThrow(
      PackManifestError,
    );
  });

  it("rejects a manifest without the 001 version prefix", () => {
    const manifest = pushManifest(
      0,
      manifestBody({
        hostId: HOST,
        tag: HISTORY_RECORD_TAG,
        startIdx: 0,
        endIdx: 0,
      }).slice(3),
    );
    expect(() => packManifestRecord(manifest, store, KEY)).toThrow(
      PackManifestError,
    );
  });

  it("rejects a record that is not tagged packfile", () => {
    pushRecord(historyFields(0));
    const notAManifest: StoredRecord = {
      id: recordId(),
      idx: 0,
      hostId: HOST,
      timestampNs: 1n,
      version: "v2",
      tag: HISTORY_RECORD_TAG,
      data: { raw: "{}", cek: "" },
    };
    expect(() => packManifestRecord(notAManifest, store, KEY)).toThrow(
      PackManifestError,
    );
  });

  it("fails the pack when the store cannot be read", () => {
    pushRecord(historyFields(0));
    const manifest = manifestFor(0, 0, 0);
    store.close();
    try {
      expect(() => packManifestRecord(manifest, store, KEY)).toThrow();
    } finally {
      store = openRecordsStore(
        join(dir, "records.db"),
        createNodeRecordsStoreDeps(),
      );
    }
  });
});
