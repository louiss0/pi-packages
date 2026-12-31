/**
 * PASERK v4 `k4` key primitives used by the Atuin encryption envelope:
 *
 * - `k4.local.` — the plaintext symmetric key string PASETO consumes.
 * - `k4.lid.` — the key ID (BLAKE2b-256... actually 33-byte digest) that lets
 *   a reader pick the right wrapping key before unwrapping a CEK.
 * - `k4.local-wrap.pie.` — the PIE (RFC 5297-style) key wrap that protects
 *   each record's content-encryption key under the user's master key.
 *
 * Algorithms mirror `rusty_paserk` 0.5.0 (`operations/ID.md`,
 * `operations/Wrap/pie.md` in paseto-standard/paserk) and are verified against
 * the official PASERK test vectors vendored in `fixtures/paseto/`.
 */

import { hash } from "@stablelib/blake2b";
import { streamXOR } from "@stablelib/xchacha20";

import {
  base64UrlToBytes,
  bytesToBase64Url,
  concatBytes,
  constantTimeEqual,
  utf8ToBytes,
} from "./encoding";
import { AtuinCryptoError } from "./errors";
import { secureRandomBytes, type RandomBytesFn } from "./random";

export const PASERK_LOCAL_PREFIX = "k4.local.";
export const PASERK_LID_PREFIX = "k4.lid.";
export const PASERK_LOCAL_WRAP_PIE_PREFIX = "k4.local-wrap.pie.";

export const LOCAL_KEY_BYTES = 32;
/** tag(32) || nonce(32) || wrapped-key(32) */
export const WRAPPED_LOCAL_KEY_BYTES = 96;
export const KEY_ID_BYTES = 33;
/** wpk(96) || kid(33) — the packed CEK envelope length. */
export const CEK_BYTES = WRAPPED_LOCAL_KEY_BYTES + KEY_ID_BYTES;
const LOCAL_WRAP_TAG_MESSAGE_PREFIX = utf8ToBytes("k4.local-wrap.pie.");

function paserkError(code: string, message: string): AtuinCryptoError {
  return new AtuinCryptoError(code, message);
}

function requireKeyBytes(key: Uint8Array, code: string): void {
  if (key.length !== LOCAL_KEY_BYTES) {
    throw paserkError(code, `key must be ${LOCAL_KEY_BYTES} bytes`);
  }
}

/** `k4.local.<base64url_nopad(key)>` — the string form `paseto-ts` consumes. */
export function paserkLocalString(key: Uint8Array): string {
  requireKeyBytes(key, "paserk.key");
  return `${PASERK_LOCAL_PREFIX}${bytesToBase64Url(key)}`;
}

/** Strict inverse of {@link paserkLocalString}. */
export function parsePaserkLocalString(text: string): Uint8Array {
  if (!text.startsWith(PASERK_LOCAL_PREFIX)) {
    throw paserkError("paserk.header", "not a k4.local key string");
  }
  const body = text.slice(PASERK_LOCAL_PREFIX.length);
  if (body.length !== 43) {
    throw paserkError("paserk.decode", "k4.local payload must be 43 chars");
  }
  const key = base64UrlToBytes(body, "paserk.decode");
  if (key.length !== LOCAL_KEY_BYTES) {
    throw paserkError("paserk.decode", "k4.local key must decode to 32 bytes");
  }
  return key;
}

/**
 * `k4.lid.<base64url_nopad(id)>` where `id` is the 33-byte unkeyed BLAKE2b
 * digest of `"k4.lid.k4.local." || base64url_nopad(key)`.
 */
export function paserkKeyId(key: Uint8Array): string {
  requireKeyBytes(key, "paserk.key");
  const p = bytesToBase64Url(key);
  const id = hash(
    concatBytes(utf8ToBytes("k4.lid.k4.local."), utf8ToBytes(p)),
    KEY_ID_BYTES,
  );
  return `${PASERK_LID_PREFIX}${bytesToBase64Url(id)}`;
}

/** Strict inverse of {@link paserkKeyId}; returns the 33-byte id. */
export function parsePaserkKeyId(text: string): Uint8Array {
  if (!text.startsWith(PASERK_LID_PREFIX)) {
    throw paserkError("paserk.header", "not a k4.lid key id");
  }
  const body = text.slice(PASERK_LID_PREFIX.length);
  const id = base64UrlToBytes(body, "paserk.decode");
  if (id.length !== KEY_ID_BYTES) {
    throw paserkError("paserk.decode", "k4.lid id must decode to 33 bytes");
  }
  return id;
}

/**
 * PIE-wrap a 32-byte plaintext key under a 32-byte wrapping (master) key.
 * Returns the `k4.local-wrap.pie.<tag||nonce||ciphertext>` token.
 *
 * `nonce` may be supplied for deterministic output (tests / vectors); when
 * omitted, `randomBytes` supplies 32 bytes of nonce.
 */
export function pieWrapLocalKey(
  plaintextKey: Uint8Array,
  wrappingKey: Uint8Array,
  options?: {
    nonce?: Uint8Array | undefined;
    randomBytes?: RandomBytesFn | undefined;
  },
): string {
  requireKeyBytes(plaintextKey, "paserk.key");
  requireKeyBytes(wrappingKey, "paserk.key");
  const random = options?.randomBytes ?? secureRandomBytes;
  const nonce = options?.nonce ?? random(32);
  if (nonce.length !== 32) {
    throw paserkError("paserk.nonce", "wrap nonce must be 32 bytes");
  }

  // Ek: keyed BLAKE2b with a 56-byte digest over 0x80||n, split into the
  // XChaCha20 key (first 32 bytes) and the 24-byte X nonce (last 24).
  const ek = hash(concatBytes(new Uint8Array([0x80]), nonce), 56, {
    key: wrappingKey,
  });
  const encKey = ek.slice(0, 32);
  const encNonce = ek.slice(32, 56);

  // Ak = keyed BLAKE2b-256 over 0x81||n.
  const ak = hash(concatBytes(new Uint8Array([0x81]), nonce), 32, {
    key: wrappingKey,
  });

  const ciphertext = streamXOR(
    encKey,
    encNonce,
    plaintextKey,
    new Uint8Array(plaintextKey.length),
  );

  const tag = hash(
    concatBytes(LOCAL_WRAP_TAG_MESSAGE_PREFIX, nonce, ciphertext),
    32,
    { key: ak },
  );

  return `${PASERK_LOCAL_WRAP_PIE_PREFIX}${bytesToBase64Url(
    concatBytes(tag, nonce, ciphertext),
  )}`;
}

/**
 * Inverse of {@link pieWrapLocalKey}. Throws `paserk.tag` on authentication
 * failure (wrong wrapping key or corrupted token) and `paserk.decode` /
 * `paserk.header` on malformed input.
 */
export function pieUnwrapLocalKey(
  token: string,
  wrappingKey: Uint8Array,
): Uint8Array {
  requireKeyBytes(wrappingKey, "paserk.key");
  if (!token.startsWith(PASERK_LOCAL_WRAP_PIE_PREFIX)) {
    throw paserkError("paserk.header", "not a k4.local-wrap.pie token");
  }
  const packed = base64UrlToBytes(
    token.slice(PASERK_LOCAL_WRAP_PIE_PREFIX.length),
    "paserk.decode",
  );
  if (packed.length !== WRAPPED_LOCAL_KEY_BYTES) {
    throw paserkError(
      "paserk.decode",
      `wrapped key must decode to ${WRAPPED_LOCAL_KEY_BYTES} bytes`,
    );
  }
  const tag = packed.slice(0, 32);
  const nonce = packed.slice(32, 64);
  const ciphertext = packed.slice(64, 96);

  const ak = hash(concatBytes(new Uint8Array([0x81]), nonce), 32, {
    key: wrappingKey,
  });
  const expectedTag = hash(
    concatBytes(LOCAL_WRAP_TAG_MESSAGE_PREFIX, nonce, ciphertext),
    32,
    { key: ak },
  );
  if (!constantTimeEqual(tag, expectedTag)) {
    throw paserkError("paserk.tag", "wrapped-key authentication failed");
  }

  const ek = hash(concatBytes(new Uint8Array([0x80]), nonce), 56, {
    key: wrappingKey,
  });
  const plaintext = streamXOR(
    ek.slice(0, 32),
    ek.slice(32, 56),
    ciphertext,
    new Uint8Array(ciphertext.length),
  );
  return plaintext;
}
