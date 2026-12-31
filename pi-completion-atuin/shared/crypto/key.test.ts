import { describe, expect, it } from "vitest";

import { loadKeyEncodings } from "../../test/crypto-fixtures";
import { bytesToBase64 } from "./encoding";
import { AtuinCryptoError } from "./errors";
import { AtuinKey } from "./key";

const fixture = loadKeyEncodings();
const keyBytes = new Uint8Array(fixture.key.bytes);

function expectCryptoError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AtuinCryptoError);
    expect((error as AtuinCryptoError).code).toBe(code);
    return;
  }
  expect.unreachable(`expected AtuinCryptoError(${code})`);
}

describe("AtuinKey.decode (key-file format)", () => {
  it("decodes every historically emitted encoding to the same key", () => {
    for (const encoded of Object.values(fixture.encodings)) {
      const key = AtuinKey.decode(encoded);
      expect(key.asBytes()).toEqual(keyBytes);
    }
  });

  it("decodes a bare 32-byte key (pre-msgpack form)", () => {
    // Covered by the "raw32" entry in the fixture encodings.
    expect(fixture.encodings["raw32"]).toBeDefined();
  });

  it("encodes to the canonical msgpack-array16 form", () => {
    expect(AtuinKey.fromBytes(keyBytes).encode()).toBe(
      fixture.encodings["canonical-array16"],
    );
  });

  it("trims trailing whitespace before decoding", () => {
    const encoded = fixture.encodings["canonical-array16"];
    expect(AtuinKey.decode(`${encoded}\n`).asBytes()).toEqual(keyBytes);
    expect(AtuinKey.decode(`${encoded}  \t`).asBytes()).toEqual(keyBytes);
  });

  it("rejects blank input as key.empty (upstream regression guard)", () => {
    expectCryptoError(() => AtuinKey.decode(""), "key.empty");
    expectCryptoError(() => AtuinKey.decode("\n"), "key.empty");
    expectCryptoError(() => AtuinKey.decode("   "), "key.empty");
  });

  it("rejects invalid base64", () => {
    expectCryptoError(() => AtuinKey.decode("not base64!!!"), "key.b64-decode");
    expectCryptoError(() => AtuinKey.decode("AA"), "key.b64-decode");
  });

  it("rejects msgpack blobs that are not a 32-byte key", () => {
    // fixint marker 0x05 -> InvalidToken upstream
    expectCryptoError(
      () => AtuinKey.decode(bytesToBase64(new Uint8Array([0x05, 1, 2, 3]))),
      "key.invalid-token",
    );
    // Bin8 with wrong length -> InvalidSize
    expectCryptoError(
      () =>
        AtuinKey.decode(
          bytesToBase64(new Uint8Array([0xc4, 0x05, 1, 2, 3, 4, 5])),
        ),
      "key.invalid-size",
    );
    // Bin8 len=32 but truncated payload -> FailedToParseSlice upstream
    expectCryptoError(
      () =>
        AtuinKey.decode(
          bytesToBase64(new Uint8Array([0xc4, 0x20, ...new Uint8Array(10)])),
        ),
      "key.invalid-slice",
    );
    // Array16 with wrong element count -> InvalidSize
    expectCryptoError(
      () =>
        AtuinKey.decode(
          bytesToBase64(new Uint8Array([0xdc, 0x00, 0x05, 1, 2, 3, 4, 5])),
        ),
      "key.invalid-size",
    );
    // Array16 truncated mid-elements -> DecodingError
    expectCryptoError(
      () =>
        AtuinKey.decode(
          bytesToBase64(new Uint8Array([0xdc, 0x00, 0x20, 1, 2, 3])),
        ),
      "key.msgpack",
    );
  });
});

describe("AtuinKey.fromUserInput (mnemonic-or-key, upstream try_from_mnemonic)", () => {
  it("accepts the BIP39 English mnemonic of the key", () => {
    const key = AtuinKey.fromUserInput(fixture.mnemonic.phrase);
    expect(key.asBytes()).toEqual(keyBytes);
  });

  it("accepts an encoded key string (invalid-word fallback to base64)", () => {
    for (const encoded of Object.values(fixture.encodings)) {
      expect(AtuinKey.fromUserInput(encoded).asBytes()).toEqual(keyBytes);
    }
  });

  it("rejects a mnemonic with a bad checksum WITHOUT trying base64", () => {
    // Valid wordlist words, valid count, corrupted checksum.
    const phrase = fixture.mnemonic.phrase;
    const words = phrase.split(" ");
    words[words.length - 1] = "abandon";
    expectCryptoError(
      () => AtuinKey.fromUserInput(words.join(" ")),
      "mnemonic.invalid",
    );
  });

  it("rejects a valid-checksum mnemonic whose entropy is not 32 bytes", () => {
    // 12-word mnemonic -> 16 bytes of entropy -> upstream InvalidMnemonic.
    const short =
      "legal winner thank year wave sausage worth useful legal winner thank yellow";
    expectCryptoError(() => AtuinKey.fromUserInput(short), "mnemonic.invalid");
  });

  it("rejects gibberish that is neither mnemonic nor key", () => {
    expectCryptoError(
      () => AtuinKey.fromUserInput("not a key or a mnemonic at all"),
      "mnemonic.invalid",
    );
  });
});

describe("AtuinKey.toMnemonic", () => {
  it("produces the fixture phrase", () => {
    expect(AtuinKey.fromBytes(keyBytes).toMnemonic()).toBe(
      fixture.mnemonic.phrase,
    );
  });
});

describe("AtuinKey basics", () => {
  it("generates 32-byte keys", () => {
    const key = AtuinKey.generate();
    expect(key.asBytes()).toHaveLength(32);
    expect(AtuinKey.generate().asBytes()).not.toEqual(key.asBytes());
  });

  it("honors an injected random source", () => {
    const scripted = new Uint8Array(32).fill(0x5a);
    const key = AtuinKey.generate(() => scripted);
    expect(key.asBytes()).toEqual(scripted);
  });

  it("fromBytes rejects non-32-byte input", () => {
    expectCryptoError(
      () => AtuinKey.fromBytes(new Uint8Array(31)),
      "key.invalid-size",
    );
    expectCryptoError(
      () => AtuinKey.fromBytes(new Uint8Array(33)),
      "key.invalid-size",
    );
  });

  it("equals compares key bytes", () => {
    expect(
      AtuinKey.fromBytes(keyBytes).equals(
        AtuinKey.decode(fixture.encodings["canonical-array16"]),
      ),
    ).toBe(true);
    expect(AtuinKey.fromBytes(keyBytes).equals(AtuinKey.generate())).toBe(
      false,
    );
  });
});
