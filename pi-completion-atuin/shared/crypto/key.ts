/**
 * The Atuin master encryption key (`paseto_v4::Key` upstream).
 *
 * On disk the key is a base64(standard)-encoded msgpack array of 32 bytes —
 * historically also a msgpack `bin 8` blob or a bare 32-byte string; every
 * form ever emitted must keep decoding. User-facing input
 * (`ATUIN_ENCRYPTION_KEY`, `--key` flags) additionally accepts a BIP39
 * English mnemonic, mirroring upstream `Key::try_from_mnemonic`.
 */

import { entropyToMnemonic, mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";

import { base64ToBytes, bytesToBase64 } from "./encoding";
import { AtuinCryptoError } from "./errors";
import { secureRandomBytes, type RandomBytesFn } from "./random";

export const ATUIN_KEY_BYTES = 32;

const MSGPACK_BIN8 = 0xc4;
const MSGPACK_ARRAY16 = 0xdc;

// Unicode White_Space property — what Rust's `char::is_whitespace` (and thus
// `str::trim_end` / `split_whitespace`) covers. JS `\s` additionally matches
// U+FEFF, which Rust does not, so it cannot be used here.
const UNICODE_WHITESPACE_CODES = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2028, 0x2029,
  0x202f, 0x205f, 0x3000,
]);

function isUnicodeWhitespace(char: string): boolean {
  const cp = char.codePointAt(0) ?? 0;
  return UNICODE_WHITESPACE_CODES.has(cp) || (cp >= 0x2000 && cp <= 0x200a);
}

/** Rust `str::trim_end` equivalent. */
function trimEndUnicode(text: string): string {
  let end = text.length;
  while (end > 0 && isUnicodeWhitespace(text.charAt(end - 1))) end--;
  return text.slice(0, end);
}

/** Rust `split_whitespace` equivalent: split on runs of White_Space. */
function splitUnicodeWhitespace(text: string): string[] {
  const words: string[] = [];
  let current = "";
  for (const char of text) {
    if (isUnicodeWhitespace(char)) {
      if (current.length > 0) {
        words.push(current);
        current = "";
      }
    } else {
      current += char;
    }
  }
  if (current.length > 0) words.push(current);
  return words;
}

function keyError(code: string, message: string): AtuinCryptoError {
  return new AtuinCryptoError(code, message);
}

/** msgpack `array 16` header + each byte as the most compact uint. */
function encodeKeyMsgpack(key: Uint8Array): Uint8Array {
  const out = new Uint8Array(3 + key.length * 2);
  out[0] = MSGPACK_ARRAY16;
  out[1] = (key.length >> 8) & 0xff;
  out[2] = key.length & 0xff;
  let pos = 3;
  for (const byte of key) {
    if (byte < 0x80) {
      out[pos] = byte;
      pos += 1;
    } else {
      out[pos] = 0xcc;
      out[pos + 1] = byte;
      pos += 2;
    }
  }
  return out.slice(0, pos);
}

/**
 * Decode one msgpack integer element (as upstream `rmp::decode::read_int`
 * does for a `u8` slot): unsigned fixint, u8/u16/u32/u64, or signed
 * i8/i16/i32/i64 markers; the value must fit in 0..=255.
 */
function readMsgpackInt(
  buf: Uint8Array,
  pos: number,
): { value: number; next: number } {
  const marker = buf[pos];
  if (marker === undefined) {
    throw keyError("key.msgpack", "truncated msgpack integer");
  }
  if (marker <= 0x7f) return { value: marker, next: pos + 1 };
  const readUInt = (size: number): { value: number; next: number } => {
    if (pos + 1 + size > buf.length) {
      throw keyError("key.msgpack", "truncated msgpack integer");
    }
    let value = 0;
    for (let i = 0; i < size; i++) {
      value = value * 256 + (buf[pos + 1 + i] ?? 0);
    }
    return { value, next: pos + 1 + size };
  };
  const readInt = (size: number): { value: number; next: number } => {
    const { value: magnitude, next } = readUInt(size);
    // Two's-complement sign extension for signed markers.
    const bits = size * 8;
    const signed =
      magnitude >= 2 ** (bits - 1) ? magnitude - 2 ** bits : magnitude;
    return { value: signed, next };
  };
  switch (marker) {
    case 0xcc:
      return readUInt(1);
    case 0xcd:
      return readUInt(2);
    case 0xce:
      return readUInt(4);
    case 0xcf:
      return readUInt(8);
    case 0xd0:
      return readInt(1);
    case 0xd1:
      return readInt(2);
    case 0xd2:
      return readInt(4);
    case 0xd3:
      return readInt(8);
    default:
      throw keyError(
        "key.msgpack",
        `unsupported msgpack int marker 0x${marker.toString(16)}`,
      );
  }
}

/** Mirror of upstream `Key::decode`: base64 -> raw32 -> msgpack bin8/array16. */
function decodeKeyBytes(text: string): Uint8Array {
  // `base64ToBytes` already throws `key.b64-decode` on failure.
  const buf = base64ToBytes(trimEndUnicode(text));

  if (buf.length === ATUIN_KEY_BYTES) return buf;
  if (buf.length === 0) {
    throw keyError("key.empty", "key is empty");
  }

  const marker = buf[0];
  if (marker === MSGPACK_BIN8) {
    if (buf.length < 2) {
      throw keyError("key.msgpack", "truncated msgpack bin8 header");
    }
    const len = buf[1] ?? 0;
    if (len !== ATUIN_KEY_BYTES) {
      throw keyError("key.invalid-size", `bin8 length ${len} != 32`);
    }
    if (buf.length !== 2 + ATUIN_KEY_BYTES) {
      throw keyError(
        "key.invalid-slice",
        "bin8 payload is not exactly 32 bytes",
      );
    }
    return buf.slice(2, 2 + ATUIN_KEY_BYTES);
  }
  if (marker === MSGPACK_ARRAY16) {
    if (buf.length < 3) {
      throw keyError("key.msgpack", "truncated msgpack array16 header");
    }
    const len = ((buf[1] ?? 0) << 8) | (buf[2] ?? 0);
    if (len !== ATUIN_KEY_BYTES) {
      throw keyError("key.invalid-size", `array16 length ${len} != 32`);
    }
    const key = new Uint8Array(ATUIN_KEY_BYTES);
    let pos = 3;
    for (let i = 0; i < ATUIN_KEY_BYTES; i++) {
      const { value, next } = readMsgpackInt(buf, pos);
      pos = next;
      if (value < 0 || value > 0xff) {
        throw keyError("key.msgpack", "array element out of u8 range");
      }
      key[i] = value;
    }
    // Upstream does not check for trailing bytes after the 32 elements.
    return key;
  }
  throw keyError(
    "key.invalid-token",
    `unrecognized key encoding marker 0x${(marker ?? 0).toString(16)}`,
  );
}

const WORD_SET = new Set(wordlist);

/**
 * Classify a would-be mnemonic the way upstream `Mnemonic::from_phrase`
 * error kinds drive `try_from_mnemonic`: returns "ok" with the entropy,
 * "invalid-word" (-> base64 fallback), "invalid-length", or "invalid".
 */
function mnemonicEntropy(
  phrase: string,
):
  | { kind: "ok"; entropy: Uint8Array }
  | { kind: "invalid-word" }
  | { kind: "invalid-length" }
  | { kind: "invalid" } {
  // Upstream normalizes with split_whitespace + per-word NFKD + join(" ").
  const words = splitUnicodeWhitespace(phrase).map((w) => w.normalize("NFKD"));
  // Word validity is checked before the word count upstream.
  for (const word of words) {
    if (!WORD_SET.has(word)) return { kind: "invalid-word" };
  }
  if (![12, 15, 18, 21, 24].includes(words.length)) {
    return { kind: "invalid-length" };
  }
  try {
    const entropy = mnemonicToEntropy(words.join(" "), wordlist);
    return { kind: "ok", entropy };
  } catch {
    // Only the checksum can fail at this point (words and count pre-checked).
    return { kind: "invalid" };
  }
}

export class AtuinKey {
  private constructor(private readonly keyBytes: Uint8Array) {}

  /** 32 fresh random bytes. */
  static generate(randomBytes: RandomBytesFn = secureRandomBytes): AtuinKey {
    return AtuinKey.fromBytes(randomBytes(ATUIN_KEY_BYTES));
  }

  static fromBytes(bytes: Uint8Array): AtuinKey {
    if (bytes.length !== ATUIN_KEY_BYTES) {
      throw keyError(
        "key.invalid-size",
        `key must be ${ATUIN_KEY_BYTES} bytes`,
      );
    }
    return new AtuinKey(bytes.slice());
  }

  /**
   * Decode a key-file string (base64 of raw bytes or msgpack). Mirrors
   * upstream `Key::decode`.
   */
  static decode(text: string): AtuinKey {
    return AtuinKey.fromBytes(decodeKeyBytes(text));
  }

  /**
   * Decode user-supplied key material: a BIP39 English mnemonic, or (via the
   * upstream invalid-word fallback) an encoded key string. Mirrors
   * `Key::try_from_mnemonic`.
   */
  static fromUserInput(text: string): AtuinKey {
    const result = mnemonicEntropy(text);
    switch (result.kind) {
      case "ok": {
        // Only a 24-word mnemonic yields 32 bytes of entropy; other valid
        // lengths map to upstream `InvalidMnemonic`, not `InvalidLength`.
        if (result.entropy.length !== ATUIN_KEY_BYTES) {
          throw keyError(
            "mnemonic.invalid",
            "mnemonic entropy is not 32 bytes",
          );
        }
        return AtuinKey.fromBytes(result.entropy);
      }
      case "invalid-word": {
        try {
          return AtuinKey.decode(text);
        } catch {
          throw keyError(
            "mnemonic.invalid",
            "input is neither a mnemonic nor a key",
          );
        }
      }
      case "invalid-length":
        throw keyError(
          "mnemonic.invalid-length",
          "mnemonic has an invalid word count",
        );
      case "invalid":
        throw keyError("mnemonic.invalid", "mnemonic checksum is invalid");
    }
  }

  /** Canonical key-file encoding: base64(msgpack array16 of the 32 bytes). */
  encode(): string {
    return bytesToBase64(encodeKeyMsgpack(this.keyBytes));
  }

  /** BIP39 English mnemonic (24 words) of the key entropy. */
  toMnemonic(): string {
    return entropyToMnemonic(this.keyBytes, wordlist);
  }

  asBytes(): Uint8Array {
    return this.keyBytes.slice();
  }

  equals(other: AtuinKey): boolean {
    if (this.keyBytes.length !== other.keyBytes.length) return false;
    let diff = 0;
    for (let i = 0; i < this.keyBytes.length; i++) {
      diff |= (this.keyBytes[i] ?? 0) ^ (other.keyBytes[i] ?? 0);
    }
    return diff === 0;
  }
}
