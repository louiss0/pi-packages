import { describe, expect, it } from "vitest";

import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  bytesToUtf8,
  concatBytes,
  constantTimeEqual,
  utf8ToBytes,
} from "./encoding";
import { AtuinCryptoError } from "./errors";

describe("bytesToBase64 / base64ToBytes (RFC 4648 standard, padded)", () => {
  it("round-trips arbitrary bytes", () => {
    const cases: Uint8Array[] = [
      new Uint8Array(0),
      new Uint8Array([0]),
      new Uint8Array([1, 2, 3]),
      new Uint8Array([250, 251, 252, 253, 254, 255]),
      new Uint8Array(32).fill(0xab),
    ];
    for (const bytes of cases) {
      expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
    }
  });

  it("matches known encodings", () => {
    expect(bytesToBase64(utf8ToBytes("foobar"))).toBe("Zm9vYmFy");
    expect(bytesToBase64(utf8ToBytes("f"))).toBe("Zg==");
    expect(bytesToBase64(utf8ToBytes("fo"))).toBe("Zm8=");
    expect(base64ToBytes("Zm9vYmFy")).toEqual(utf8ToBytes("foobar"));
  });

  it("rejects non-canonical input", () => {
    // bad characters
    expect(() => base64ToBytes("Zm9v YmFy")).toThrow(AtuinCryptoError);
    expect(() => base64ToBytes("Zm9v-YmFy")).toThrow(AtuinCryptoError);
    // wrong length (mod 4 == 1)
    expect(() => base64ToBytes("Z")).toThrow(AtuinCryptoError);
    // non-zero trailing bits: "Zh==" decodes like "Zg==" but is non-canonical
    expect(() => base64ToBytes("Zh==")).toThrow(AtuinCryptoError);
    // misplaced padding
    expect(() => base64ToBytes("Zg==Zg==")).toThrow(AtuinCryptoError);
    expect(() => base64ToBytes("=g==")).toThrow(AtuinCryptoError);
  });
});

describe("bytesToBase64Url / base64UrlToBytes (URL-safe, unpadded)", () => {
  it("round-trips arbitrary bytes", () => {
    const cases: Uint8Array[] = [
      new Uint8Array(0),
      new Uint8Array([0]),
      new Uint8Array([251, 255, 190, 239]),
      new Uint8Array(32).fill(0xff),
      new Uint8Array([0xfb, 0xff, 0xfe]),
    ];
    for (const bytes of cases) {
      expect(base64UrlToBytes(bytesToBase64Url(bytes))).toEqual(bytes);
    }
  });

  it("uses the URL-safe alphabet without padding", () => {
    // 0xfb 0xff -> "-_8" in base64url (vs "+/8=" in standard)
    expect(bytesToBase64Url(new Uint8Array([0xfb, 0xff]))).toBe("-_8");
    expect(bytesToBase64(new Uint8Array([0xfb, 0xff]))).toBe("+/8=");
  });

  it("rejects padding and non-canonical input", () => {
    expect(() => base64UrlToBytes("-__=")).toThrow(AtuinCryptoError);
    expect(() => base64UrlToBytes("+/8=")).toThrow(AtuinCryptoError);
    expect(() => base64UrlToBytes("AB=C")).toThrow(AtuinCryptoError);
    // length % 4 == 1 is undecodable
    expect(() => base64UrlToBytes("A")).toThrow(AtuinCryptoError);
    expect(() => base64UrlToBytes("ABCDA")).toThrow(AtuinCryptoError);
    // non-zero trailing bits: "AR" and "AQ" both decode to 0x01 but only
    // "AQ" is canonical (low 4 bits of the final char must be zero)
    expect(() => base64UrlToBytes("AR")).toThrow(AtuinCryptoError);
    expect(base64UrlToBytes("AQ")).toEqual(new Uint8Array([1]));
    // standard-alphabet characters are rejected
    expect(() => base64UrlToBytes("a+b")).toThrow(AtuinCryptoError);
    expect(() => base64UrlToBytes("a/b")).toThrow(AtuinCryptoError);
  });
});

describe("concatBytes / utf8 helpers / constantTimeEqual", () => {
  it("concatenates", () => {
    expect(concatBytes(new Uint8Array([1]), new Uint8Array([2, 3]))).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(concatBytes()).toEqual(new Uint8Array(0));
  });

  it("utf8 round-trips", () => {
    expect(bytesToUtf8(utf8ToBytes('{"a":"b"}'))).toBe('{"a":"b"}');
    expect(utf8ToBytes("héllo")).toEqual(
      new Uint8Array([0x68, 0xc3, 0xa9, 0x6c, 0x6c, 0x6f]),
    );
  });

  it("constantTimeEqual compares bytes", () => {
    expect(
      constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2])),
    ).toBe(true);
    expect(
      constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3])),
    ).toBe(false);
    expect(constantTimeEqual(new Uint8Array([1]), new Uint8Array([1, 2]))).toBe(
      false,
    );
  });
});
