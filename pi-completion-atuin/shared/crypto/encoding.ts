/**
 * Byte and base64 helpers for the Atuin encryption envelope.
 *
 * The decoders are strict and canonical, mirroring the Rust `base64` crate
 * engines upstream uses (`STANDARD` for key files, `URL_SAFE_NO_PAD` for
 * PASETO payloads and PASERK strings): invalid characters, misplaced padding,
 * bad lengths, and non-zero trailing bits are all rejected. Canonicality is
 * enforced by re-encoding the decoded bytes and comparing to the input, which
 * also guarantees the decoded length is exact (unlike lenient decoders that
 * over-allocate).
 */

import { AtuinCryptoError } from "./errors";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function utf8ToBytes(text: string): Uint8Array {
  return encoder.encode(text);
}

export function bytesToUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export function concatBytes(...parts: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

const STANDARD_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function sextetMap(alphabet: string): Int16Array {
  const map = new Int16Array(128).fill(-1);
  for (let i = 0; i < 64; i++) {
    map[alphabet.charCodeAt(i)] = i;
  }
  return map;
}

const STANDARD_MAP = sextetMap(STANDARD_ALPHABET);
const URL_MAP = sextetMap(URL_ALPHABET);

function encodeBase64(
  bytes: Uint8Array,
  alphabet: string,
  padded: boolean,
): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = i + 1 < bytes.length ? (bytes[i + 1] ?? 0) : 0;
    const b2 = i + 2 < bytes.length ? (bytes[i + 2] ?? 0) : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += alphabet[(n >>> 18) & 63];
    out += alphabet[(n >>> 12) & 63];
    if (i + 1 < bytes.length) {
      out += alphabet[(n >>> 6) & 63];
    } else if (padded) {
      out += "=";
    }
    if (i + 2 < bytes.length) {
      out += alphabet[n & 63];
    } else if (padded) {
      out += "=";
    }
  }
  return out;
}

function decodeBase64(
  text: string,
  alphabet: string,
  map: Int16Array,
  padded: boolean,
  code: string,
): Uint8Array {
  let dataLength = text.length;
  if (padded) {
    if (text.length % 4 !== 0) {
      throw new AtuinCryptoError(code, "invalid base64 length");
    }
    let pad = 0;
    while (dataLength > 0 && text.charCodeAt(dataLength - 1) === 0x3d) {
      pad++;
      dataLength--;
    }
    if (pad > 2) {
      throw new AtuinCryptoError(code, "too much base64 padding");
    }
  } else if (text.includes("=")) {
    throw new AtuinCryptoError(code, "unexpected base64 padding");
  }
  if (!padded && dataLength % 4 === 1) {
    throw new AtuinCryptoError(code, "invalid base64 length");
  }

  const sextets = new Uint8Array(dataLength);
  for (let i = 0; i < dataLength; i++) {
    const charCode = text.charCodeAt(i);
    const sextet = charCode < 128 ? map[charCode] : -1;
    if (sextet === undefined || sextet < 0) {
      throw new AtuinCryptoError(code, "invalid base64 character");
    }
    sextets[i] = sextet;
  }

  const outLength = Math.floor((dataLength * 6) / 8);
  const out = new Uint8Array(outLength);
  let carry = 0;
  let bits = 0;
  let pos = 0;
  for (const sextet of sextets) {
    carry = (carry << 6) | sextet;
    bits += 6;
    while (bits >= 8) {
      bits -= 8;
      if (pos < outLength) out[pos] = (carry >>> bits) & 0xff;
      pos++;
    }
    carry &= (1 << bits) - 1;
  }

  const canonical = encodeBase64(out, alphabet, padded);
  if (canonical !== text) {
    throw new AtuinCryptoError(code, "non-canonical base64");
  }
  return out;
}

/** RFC 4648 standard base64, padded — the Atuin key-file alphabet. */
export function bytesToBase64(bytes: Uint8Array): string {
  return encodeBase64(bytes, STANDARD_ALPHABET, true);
}

export function base64ToBytes(
  text: string,
  code = "key.b64-decode",
): Uint8Array {
  return decodeBase64(text, STANDARD_ALPHABET, STANDARD_MAP, true, code);
}

/** RFC 4648 base64url without padding — the PASETO/PASERK alphabet. */
export function bytesToBase64Url(bytes: Uint8Array): string {
  return encodeBase64(bytes, URL_ALPHABET, false);
}

export function base64UrlToBytes(
  text: string,
  code = "encoding.base64url",
): Uint8Array {
  return decodeBase64(text, URL_ALPHABET, URL_MAP, false, code);
}
