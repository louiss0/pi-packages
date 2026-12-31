import { describe, expect, it } from "vitest";

import { hexToBytes, loadGoldenRecord } from "../../test/crypto-fixtures";
import { base64UrlToBytes, bytesToBase64Url } from "./encoding";
import { AtuinCryptoError } from "./errors";
import {
  decryptSync,
  encryptedDataFromJson,
  encryptedDataToJson,
  encryptSync,
  packEncryptedData,
  reencryptSync,
  recordImplicitAssertion,
  unpackEncryptedData,
  type EncryptedData,
} from "./envelope";
import { AtuinKey } from "./key";

const golden = loadGoldenRecord();
const goldenKey = AtuinKey.fromBytes(hexToBytes(golden.key.hex));

function goldenAssertion(): string {
  return recordImplicitAssertion({
    id: golden.record.id,
    idx: golden.record.idx,
    version: golden.record.version,
    tag: golden.record.tag,
    host: golden.record.host,
  });
}

function goldenEncrypted(): EncryptedData {
  return { raw: golden.encrypted.raw, cek: golden.encrypted.cek };
}

function expectCryptoError(fn: () => unknown, code?: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AtuinCryptoError);
    if (code !== undefined) {
      expect((error as AtuinCryptoError).code).toBe(code);
    }
    return;
  }
  expect.unreachable("expected AtuinCryptoError");
}

describe("recordImplicitAssertion", () => {
  it("serializes AdditionalData in the frozen field order", () => {
    expect(goldenAssertion()).toBe(
      '{"id":"00000000-0000-0000-0000-000000000001","idx":7,' +
        '"version":"v1","tag":"history",' +
        '"host":"00000000-0000-0000-0000-000000000002"}',
    );
  });
});

describe("decryptSync — golden frozen record", () => {
  it("decrypts the upstream-frozen blob byte-exactly", () => {
    const plaintext = decryptSync(
      goldenEncrypted(),
      goldenKey,
      goldenAssertion(),
    );
    expect(Array.from(plaintext)).toEqual(golden.expectedPlaintext.bytes);
  });

  it("fails with a different key (kid mismatch)", () => {
    const other = AtuinKey.generate();
    expectCryptoError(
      () => decryptSync(goldenEncrypted(), other, goldenAssertion()),
      "envelope.mismatched-key",
    );
  });

  it("fails with a wrong implicit assertion", () => {
    expectCryptoError(() =>
      decryptSync(goldenEncrypted(), goldenKey, '{"id":"x"}'),
    );
  });

  it("fails when the CEK unwrap tag is corrupted", () => {
    const enc = goldenEncrypted();
    const cek = JSON.parse(enc.cek) as { wpk: string; kid: string };
    // Flip a character inside the wrapped-key payload.
    const body = cek.wpk.slice("k4.local-wrap.pie.".length);
    const flipped = body[10] === "A" ? "B" : "A";
    cek.wpk = `k4.local-wrap.pie.${body.slice(0, 10)}${flipped}${body.slice(11)}`;
    expectCryptoError(() =>
      decryptSync(
        { raw: enc.raw, cek: JSON.stringify(cek) },
        goldenKey,
        goldenAssertion(),
      ),
    );
  });

  it("fails when the token payload is corrupted", () => {
    const enc = goldenEncrypted();
    const body = enc.raw.slice("v4.local.".length);
    const flipped = body[10] === "A" ? "B" : "A";
    expectCryptoError(() =>
      decryptSync(
        {
          raw: `v4.local.${body.slice(0, 10)}${flipped}${body.slice(11)}`,
          cek: enc.cek,
        },
        goldenKey,
        goldenAssertion(),
      ),
    );
  });
});

describe("encryptSync / decryptSync round-trip", () => {
  it("round-trips arbitrary bytes with an assertion", () => {
    const key = AtuinKey.generate();
    const data = new Uint8Array([0, 1, 2, 250, 251, 252]);
    const assertion = recordImplicitAssertion({
      id: "00000000-0000-0000-0000-0000000000aa",
      idx: 42,
      version: "v2",
      tag: "kv",
      host: "00000000-0000-0000-0000-0000000000bb",
    });
    const enc = encryptSync(data, key, assertion);
    expect(enc.raw.startsWith("v4.local.")).toBe(true);
    expect(decryptSync(enc, key, assertion)).toEqual(data);
  });

  it("round-trips without an assertion", () => {
    const key = AtuinKey.generate();
    const data = utf8Like("hello atuin");
    const enc = encryptSync(data, key);
    expect(decryptSync(enc, key)).toEqual(data);
    // And fails if an assertion is supplied that wasn't used.
    expectCryptoError(() => decryptSync(enc, key, "{}"));
  });

  it("produces a cek envelope whose kid matches the key", () => {
    const key = AtuinKey.generate();
    const enc = encryptSync(new Uint8Array([1]), key);
    const cek = JSON.parse(enc.cek) as { wpk: string; kid: string };
    expect(cek.kid.startsWith("k4.lid.")).toBe(true);
    expect(cek.wpk.startsWith("k4.local-wrap.pie.")).toBe(true);
  });
});

function utf8Like(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

describe("reencryptSync", () => {
  it("rewraps the CEK under a new key, leaving raw untouched", () => {
    const oldKey = AtuinKey.generate();
    const newKey = AtuinKey.generate();
    const assertion = recordImplicitAssertion({
      id: "id",
      idx: 1,
      version: "v0",
      tag: "script",
      host: "host",
    });
    const enc = encryptSync(utf8Like("secret"), oldKey, assertion);
    const re = reencryptSync(enc, oldKey, newKey);
    expect(re.raw).toBe(enc.raw);
    expect(re.cek).not.toBe(enc.cek);
    // New key decrypts; old key no longer can (kid mismatch).
    expect(decryptSync(re, newKey, assertion)).toEqual(utf8Like("secret"));
    expectCryptoError(
      () => decryptSync(re, oldKey, assertion),
      "envelope.mismatched-key",
    );
  });
});

describe("packEncryptedData / unpackEncryptedData (EncryptedBytes)", () => {
  it("round-trips and shrinks vs the wire form", () => {
    const key = AtuinKey.generate();
    const enc = encryptSync(utf8Like("ls -la"), key);
    const packed = packEncryptedData(enc);
    expect(packed.data.length).toBeGreaterThan(0);
    expect(packed.cek).toHaveLength(129);
    expect(unpackEncryptedData(packed)).toEqual(enc);
    // Packed form must be meaningfully smaller than the wire strings.
    expect(packed.data.length * 4).toBeLessThan(enc.raw.length * 3);
    expect(packed.cek.length * 4).toBeLessThan(enc.cek.length * 3);
  });

  it.each([
    ["empty raw", "", "valid-cek"],
    ["non-prefixed raw", "v4.public.abc", "valid-cek"],
    ["non-base64 raw", "v4.local.not base64!", "valid-cek"],
    ["non-canonical raw", "v4.local.QR", "valid-cek"],
    ["footered raw", "v4.local.QUJD.REVG", "valid-cek"],
  ])("refuses non-wire-form data: %s", (_name, raw, _cek) => {
    const key = AtuinKey.generate();
    const good = encryptSync(utf8Like("x"), key);
    expectCryptoError(
      () => packEncryptedData({ raw, cek: good.cek }),
      "envelope.wire-form",
    );
  });

  it.each([
    ["not json", "x"],
    ["wrong shape", '{"wpk":"x","kid":"y"}'],
    ["reordered fields", ""],
    ["extra whitespace", ""],
    ["array", "[]"],
  ])("refuses non-wire-form cek: %s", (_name, cek) => {
    const key = AtuinKey.generate();
    const good = encryptSync(utf8Like("x"), key);
    const parsed = JSON.parse(good.cek) as { wpk: string; kid: string };
    let badCek = cek;
    if (_name === "reordered fields") {
      badCek = `{"kid":${JSON.stringify(parsed.kid)},"wpk":${JSON.stringify(parsed.wpk)}}`;
    } else if (_name === "extra whitespace") {
      badCek = `{ "wpk": ${JSON.stringify(parsed.wpk)}, "kid": ${JSON.stringify(parsed.kid)} }`;
    }
    expectCryptoError(
      () => packEncryptedData({ raw: good.raw, cek: badCek }),
      "envelope.wire-form",
    );
  });
});

describe("encryptedDataToJson / encryptedDataFromJson (wire contract)", () => {
  it("serializes with the stable wire field names", () => {
    const enc = { raw: "R", cek: "C" };
    expect(encryptedDataToJson(enc)).toBe(
      '{"data":"R","content_encryption_key":"C"}',
    );
  });

  it("parses the wire form and the historical aliases", () => {
    const enc = { raw: "R", cek: "C" };
    expect(encryptedDataFromJson(encryptedDataToJson(enc))).toEqual(enc);
    expect(encryptedDataFromJson('{"raw":"R","cek":"C"}')).toEqual(enc);
    expect(
      encryptedDataFromJson('{"data":"R","content_encryption_key":"C"}'),
    ).toEqual(enc);
  });

  it("rejects duplicate field names like serde", () => {
    expectCryptoError(() =>
      encryptedDataFromJson(
        '{"data":"R","raw":"R","content_encryption_key":"C"}',
      ),
    );
    expectCryptoError(() =>
      encryptedDataFromJson(
        '{"data":"R","cek":"C","content_encryption_key":"C"}',
      ),
    );
  });

  it("rejects missing fields, non-strings, and non-objects", () => {
    expectCryptoError(() => encryptedDataFromJson("{}"));
    expectCryptoError(() => encryptedDataFromJson('{"data":"R"}'));
    expectCryptoError(() =>
      encryptedDataFromJson('{"data":1,"content_encryption_key":"C"}'),
    );
    expectCryptoError(() => encryptedDataFromJson('"just a string"'));
    expectCryptoError(() => encryptedDataFromJson("not json"));
  });
});

describe("v4.local wire tokens produced by encryptSync", () => {
  it("uses the canonical unpadded base64url payload segment", () => {
    const key = AtuinKey.generate();
    const enc = encryptSync(utf8Like("data"), key);
    const body = enc.raw.slice("v4.local.".length);
    // One or two dot-separated segments, all canonical base64url.
    const segments = body.split(".");
    expect(segments.length).toBeLessThanOrEqual(2);
    for (const segment of segments) {
      expect(() => base64UrlToBytes(segment)).not.toThrow();
    }
    expect(bytesToBase64Url(base64UrlToBytes(segments[0]!))).toBe(segments[0]);
  });
});
