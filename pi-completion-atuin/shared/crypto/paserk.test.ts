import { describe, expect, it } from "vitest";

import {
  hexToBytes,
  loadPaserkKeyIdVectors,
  loadPaserkKeyVectors,
  loadPaserkWrapVectors,
} from "../../test/crypto-fixtures";
import { AtuinCryptoError } from "./errors";
import { base64UrlToBytes } from "./encoding";
import {
  parsePaserkKeyId,
  parsePaserkLocalString,
  paserkKeyId,
  paserkLocalString,
  pieUnwrapLocalKey,
  pieWrapLocalKey,
} from "./paserk";

describe("paserkLocalString / parsePaserkLocalString (k4.local)", () => {
  const vectors = loadPaserkKeyVectors().tests as Array<{
    name: string;
    "expect-fail": boolean;
    key: string;
    paserk: string;
  }>;

  it.each(vectors.filter((v) => !v["expect-fail"]))(
    "serializes $name",
    ({ key, paserk }) => {
      const keyBytes = hexToBytes(key);
      expect(paserkLocalString(keyBytes)).toBe(paserk);
      expect(parsePaserkLocalString(paserk)).toEqual(keyBytes);
    },
  );

  it.each(vectors.filter((v) => v["expect-fail"]))(
    "rejects $name",
    ({ paserk }) => {
      expect(() => parsePaserkLocalString(paserk)).toThrow(AtuinCryptoError);
    },
  );

  it("rejects wrong prefixes, bad base64, and wrong lengths", () => {
    expect(() => parsePaserkLocalString("k4.public.AAAA")).toThrow(
      AtuinCryptoError,
    );
    expect(() => parsePaserkLocalString("k4.local.not base64!")).toThrow(
      AtuinCryptoError,
    );
    expect(() => parsePaserkLocalString("k4.local.AA")).toThrow(
      AtuinCryptoError,
    );
  });
});

describe("paserkKeyId (k4.lid)", () => {
  const vectors = loadPaserkKeyIdVectors().tests as Array<{
    name: string;
    "expect-fail": boolean;
    key: string;
    paserk: string;
  }>;

  it.each(vectors.filter((v) => !v["expect-fail"]))(
    "derives $name",
    ({ key, paserk }) => {
      expect(paserkKeyId(hexToBytes(key))).toBe(paserk);
      expect(parsePaserkKeyId(paserk)).toHaveLength(33);
    },
  );

  it.each(vectors.filter((v) => v["expect-fail"]))(
    "rejects $name",
    ({ paserk }) => {
      // Fail vectors may carry `paserk: null`; both must be rejected.
      expect(() => parsePaserkKeyId(paserk ?? "")).toThrow(AtuinCryptoError);
    },
  );
});

describe("pieWrapLocalKey / pieUnwrapLocalKey (k4.local-wrap.pie)", () => {
  const vectors = loadPaserkWrapVectors().tests as Array<{
    name: string;
    "expect-fail": boolean;
    unwrapped: string;
    "wrapping-key": string;
    paserk: string;
  }>;

  it.each(vectors.filter((v) => !v["expect-fail"]))(
    "unwraps $name",
    ({ unwrapped, "wrapping-key": wk, paserk }) => {
      expect(pieUnwrapLocalKey(paserk, hexToBytes(wk))).toEqual(
        hexToBytes(unwrapped),
      );
    },
  );

  it.each(vectors.filter((v) => v["expect-fail"]))(
    "rejects $name",
    ({ "wrapping-key": wk, paserk }) => {
      expect(() => pieUnwrapLocalKey(paserk, hexToBytes(wk))).toThrow(
        AtuinCryptoError,
      );
    },
  );

  it("wrap is deterministic given a nonce and matches the official token", () => {
    const vector = vectors.find((v) => !v["expect-fail"]);
    expect(vector).toBeDefined();
    const ptk = hexToBytes(vector!.unwrapped);
    const wk = hexToBytes(vector!["wrapping-key"]);
    // Token layout: tag(32) || nonce(32) || ciphertext(32), base64url'd.
    const packed = parsePaserkLocalWrapPacked(vector!.paserk);
    const nonce = packed.slice(32, 64);
    expect(pieWrapLocalKey(ptk, wk, { nonce })).toBe(vector!.paserk);
  });

  it("unwrap rejects a different wrapping key", () => {
    const vector = vectors.find((v) => !v["expect-fail"]);
    expect(vector).toBeDefined();
    const other = new Uint8Array(32).fill(0x42);
    expect(() => pieUnwrapLocalKey(vector!.paserk, other)).toThrow(
      AtuinCryptoError,
    );
  });

  it("round-trips a fresh wrap/unwrap", () => {
    const ptk = new Uint8Array(32).fill(0x11);
    const wk = new Uint8Array(32).fill(0x22);
    const wrapped = pieWrapLocalKey(ptk, wk);
    expect(wrapped.startsWith("k4.local-wrap.pie.")).toBe(true);
    expect(pieUnwrapLocalKey(wrapped, wk)).toEqual(ptk);
  });
});

/** Decode a k4.local-wrap.pie token to its packed tag||nonce||ciphertext bytes. */
function parsePaserkLocalWrapPacked(token: string): Uint8Array {
  return base64UrlToBytes(token.slice("k4.local-wrap.pie.".length));
}
