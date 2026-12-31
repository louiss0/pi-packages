import { describe, expect, it } from "vitest";

import { manifestBody } from "../../test/packfile-fixtures";
import { PackManifestError, parsePackManifest } from "./manifest";

const HOST = "00000000-0000-7000-8000-0000000000aa";

function manifestRecord(
  raw: string,
  tag = "packfile",
): { tag: string; data: { raw: string; cek: string } } {
  return { tag, data: { raw, cek: "" } };
}

describe("parsePackManifest", () => {
  it("parses a v1 manifest body", () => {
    const parsed = parsePackManifest(
      manifestRecord(
        manifestBody({ hostId: HOST, tag: "history", startIdx: 3, endIdx: 7 }),
      ),
    );
    expect(parsed.coveredHostId).toBe(HOST);
    expect(parsed.coveredTag).toBe("history");
    expect(parsed.startIdx).toBe(3n);
    // Upstream `range()` is the half-open `start..end+1`.
    expect(parsed.endIdxExclusive).toBe(8n);
    expect(parsed.recordCount).toBe(5n);
  });

  it("accepts u64-range indices as bigint", () => {
    const parsed = parsePackManifest(
      manifestRecord(
        manifestBody({
          hostId: HOST,
          tag: "history",
          startIdx: 9007199254740993n,
          endIdx: 9007199254741000n,
        }),
      ),
    );
    expect(parsed.startIdx).toBe(9007199254740993n);
    expect(parsed.recordCount).toBe(8n);
  });

  it("ignores unknown manifest fields like serde", () => {
    const body =
      "001" +
      `{"host":"${HOST}","tag":"history","start_idx":0,"end_idx":1,"future":true}`;
    const parsed = parsePackManifest(manifestRecord(body));
    expect(parsed.recordCount).toBe(2n);
  });

  it("rejects a non-packfile record tag", () => {
    expect(() =>
      parsePackManifest(
        manifestRecord(
          manifestBody({
            hostId: HOST,
            tag: "history",
            startIdx: 0,
            endIdx: 1,
          }),
          "history",
        ),
      ),
    ).toThrow(PackManifestError);
  });

  it("rejects bodies without the 001 version prefix", () => {
    expect(() =>
      parsePackManifest(manifestRecord(`{"host":"${HOST}"}`)),
    ).toThrow(PackManifestError);
    expect(() => parsePackManifest(manifestRecord("00"))).toThrow(
      PackManifestError,
    );
    expect(() => parsePackManifest(manifestRecord(""))).toThrow(
      PackManifestError,
    );
  });

  it("rejects malformed JSON bodies", () => {
    expect(() => parsePackManifest(manifestRecord("001{"))).toThrow(
      PackManifestError,
    );
    expect(() =>
      parsePackManifest(manifestRecord('001{"host":"x"} trailing')),
    ).toThrow(PackManifestError);
    // serde rejects duplicate keys; the strict parser does too.
    expect(() =>
      parsePackManifest(
        manifestRecord(
          `001{"host":"${HOST}","host":"${HOST}","tag":"history","start_idx":0,"end_idx":1}`,
        ),
      ),
    ).toThrow(PackManifestError);
  });

  it("rejects missing or mistyped manifest fields", () => {
    for (const body of [
      `001{"tag":"history","start_idx":0,"end_idx":1}`, // no host
      `001{"host":"${HOST}","start_idx":0,"end_idx":1}`, // no tag
      `001{"host":"${HOST}","tag":"history","end_idx":1}`, // no start_idx
      `001{"host":"${HOST}","tag":"history","start_idx":0}`, // no end_idx
      `001{"host":"${HOST}","tag":"history","start_idx":"0","end_idx":1}`,
      `001{"host":"${HOST}","tag":"history","start_idx":0,"end_idx":-1}`,
      `001{"host":"${HOST}","tag":"history","start_idx":0,"end_idx":1.5}`,
      `001{"host":"${HOST}","tag":"history","start_idx":0,"end_idx":18446744073709551616}`,
    ]) {
      expect(() => parsePackManifest(manifestRecord(body))).toThrow(
        PackManifestError,
      );
    }
  });

  it("rejects a non-UUID manifest host", () => {
    expect(() =>
      parsePackManifest(
        manifestRecord(
          `001{"host":"not-a-uuid","tag":"history","start_idx":0,"end_idx":1}`,
        ),
      ),
    ).toThrow(PackManifestError);
  });

  it("accepts serde_uuid's urn and braced host forms", () => {
    for (const host of [
      `urn:uuid:${HOST}`,
      `{${HOST}}`,
      HOST.replaceAll("-", "").toUpperCase(),
    ]) {
      const parsed = parsePackManifest(
        manifestRecord(
          `001{"host":"${host}","tag":"history","start_idx":0,"end_idx":0}`,
        ),
      );
      expect(parsed.coveredHostId).toBe(HOST);
    }
  });

  it("rejects an inverted range like upstream record_count", () => {
    expect(() =>
      parsePackManifest(
        manifestRecord(
          manifestBody({
            hostId: HOST,
            tag: "history",
            startIdx: 5,
            endIdx: 4,
          }),
        ),
      ),
    ).toThrow(PackManifestError);
  });
});
