/**
 * The Atuin record encryption envelope (`paseto_v4.rs` upstream).
 *
 * Each record payload is encrypted under a fresh random 32-byte content
 * encryption key (CEK) as a PASETO v4.local token whose payload is
 * `{"data": "<base64url>"}`. The CEK is PIE-wrapped under the user's master
 * key and stored alongside the token as a compact JSON `{"wpk","kid"}`
 * envelope. Decryption unwraps the CEK (checking `kid` first, like upstream),
 * decrypts the token with the record's implicit assertion, and base64-decodes
 * the inner `data` field.
 *
 * `EncryptedBytes` is the packed on-disk form: the same two values with
 * base64/JSON stripped. Packing is the trust boundary — it refuses anything
 * not in the exact canonical wire form rather than guessing.
 */

import {
  base64UrlToBytes,
  bytesToBase64Url,
  concatBytes,
  constantTimeEqual,
} from "./encoding";
import { AtuinCryptoError } from "./errors";
import { AtuinKey } from "./key";
import { decryptV4Local, encryptV4Local } from "./paseto";
import {
  CEK_BYTES,
  KEY_ID_BYTES,
  LOCAL_KEY_BYTES,
  PASERK_LID_PREFIX,
  PASERK_LOCAL_WRAP_PIE_PREFIX,
  paserkKeyId,
  pieUnwrapLocalKey,
  pieWrapLocalKey,
  WRAPPED_LOCAL_KEY_BYTES,
} from "./paserk";
import { secureRandomBytes, type RandomBytesFn } from "./random";

/** Internal field names mirror the upstream Rust struct; the wire names differ. */
export interface EncryptedData {
  /** The `v4.local.` PASETO token. */
  raw: string;
  /** JSON `{"wpk","kid"}` CEK envelope. */
  cek: string;
}

/** Packed storage form of {@link EncryptedData}. */
export interface EncryptedBytes {
  /** Token payload bytes: nonce(32) || ciphertext || tag(32). */
  data: Uint8Array;
  /** wpk(96) || kid(33). */
  cek: Uint8Array;
}

/** Fields of the upstream `AdditionalData` implicit assertion. */
export interface RecordAssertionData {
  id: string;
  idx: number;
  version: string;
  tag: string;
  host: string;
}

export interface EnvelopeDeps {
  randomBytes?: RandomBytesFn | undefined;
}

function envelopeError(
  code: string,
  message: string,
  cause?: unknown,
): AtuinCryptoError {
  return new AtuinCryptoError(
    code,
    message,
    cause === undefined ? undefined : { cause },
  );
}

/**
 * Serialize the record `AdditionalData` implicit assertion. Field order is
 * frozen upstream (`id`, `idx`, `version`, `tag`, `host`) — do not reorder.
 */
export function recordImplicitAssertion(data: RecordAssertionData): string {
  if (!Number.isSafeInteger(data.idx) || data.idx < 0) {
    throw envelopeError(
      "envelope.assertion",
      "idx must be a non-negative safe integer",
    );
  }
  return (
    `{"id":${JSON.stringify(data.id)},"idx":${data.idx},` +
    `"version":${JSON.stringify(data.version)},"tag":${JSON.stringify(data.tag)},` +
    `"host":${JSON.stringify(data.host)}}`
  );
}

/**
 * Encrypt `data` under `key`. `assertion` is the serialized record metadata
 * (see {@link recordImplicitAssertion}) bound into the PASETO MAC.
 */
export function encryptSync(
  data: Uint8Array,
  key: AtuinKey,
  assertion?: string | Uint8Array,
  deps?: EnvelopeDeps,
): EncryptedData {
  const random = deps?.randomBytes ?? secureRandomBytes;
  // The CEK is both the PASETO encryption key and the value wrapped under the
  // master key — upstream `encrypt_sync` does exactly this.
  const cek = random(LOCAL_KEY_BYTES);

  const payload = `{"data":${JSON.stringify(bytesToBase64Url(data))}}`;
  const token = encryptV4Local(payload, cek, {
    ...(assertion !== undefined ? { assertion } : {}),
    getRandomValues: (array) => {
      array.set(random(array.length));
      return array;
    },
  });

  return { raw: token, cek: encryptCekJson(cek, key, random) };
}

/** Inverse of {@link encryptSync}; returns the exact original bytes. */
export function decryptSync(
  data: EncryptedData,
  key: AtuinKey,
  assertion?: string | Uint8Array,
): Uint8Array {
  const cekBytes = decryptCekJson(data.cek, key);

  const payload = decryptV4Local(data.raw, cekBytes, {
    ...(assertion !== undefined ? { assertion } : {}),
  });

  // Upstream serde-parses {"data": string} ignoring extra fields.
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  ) {
    throw envelopeError(
      "envelope.payload",
      "decrypted payload is not a JSON object",
    );
  }
  const inner = (payload as Record<string, unknown>)["data"];
  if (typeof inner !== "string") {
    throw envelopeError(
      "envelope.payload",
      'decrypted payload lacks a string "data" field',
    );
  }
  try {
    return base64UrlToBytes(inner, "envelope.data-b64");
  } catch (error) {
    throw envelopeError(
      "envelope.data-b64",
      'payload "data" is not valid base64url',
      error,
    );
  }
}

/**
 * Re-wrap the CEK under a different master key without touching the token —
 * upstream `reencrypt_sync`.
 */
export function reencryptSync(
  data: EncryptedData,
  oldKey: AtuinKey,
  newKey: AtuinKey,
  deps?: EnvelopeDeps,
): EncryptedData {
  const cek = decryptCekJson(data.cek, oldKey);
  const random = deps?.randomBytes ?? secureRandomBytes;
  return { raw: data.raw, cek: encryptCekJson(cek, newKey, random) };
}

// --- CEK JSON envelope ---------------------------------------------------

function encryptCekJson(
  cek: Uint8Array,
  key: AtuinKey,
  random: RandomBytesFn,
): string {
  if (cek.length !== LOCAL_KEY_BYTES) {
    throw envelopeError("envelope.cek", "CEK must be 32 bytes");
  }
  const keyBytes = key.asBytes();
  const wpk = pieWrapLocalKey(cek, keyBytes, { randomBytes: random });
  const kid = paserkKeyId(keyBytes);
  // serde_json::to_string of {wpk, kid} — compact, field order wpk then kid.
  return `{"wpk":${JSON.stringify(wpk)},"kid":${JSON.stringify(kid)}}`;
}

/**
 * Decode a `k4.<purpose>` PASERK string's base64url body, enforcing prefix and
 * exact decoded length — the serde `FromStr` equivalent upstream performs
 * while deserializing the CEK JSON.
 */
function decodePaserkString(
  text: string,
  prefix: string,
  expectedBytes: number,
): Uint8Array | undefined {
  if (!text.startsWith(prefix)) return undefined;
  try {
    const decoded = base64UrlToBytes(text.slice(prefix.length));
    return decoded.length === expectedBytes ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function decryptCekJson(cekJson: string, key: AtuinKey): Uint8Array {
  let parsed: unknown;
  try {
    parsed = JSON.parse(cekJson);
  } catch (error) {
    throw envelopeError(
      "envelope.cek-json",
      "CEK envelope is not valid JSON",
      error,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw envelopeError(
      "envelope.cek-json",
      "CEK envelope is not a JSON object",
    );
  }
  const { wpk, kid } = parsed as Record<string, unknown>;
  if (typeof wpk !== "string" || typeof kid !== "string") {
    throw envelopeError(
      "envelope.cek-json",
      "CEK envelope lacks wpk/kid strings",
    );
  }

  // Upstream deserializes wpk/kid into typed PASERK wrappers first: malformed
  // prefixes, base64, or lengths are JSON-shape errors before the key check.
  const wpkBytes = decodePaserkString(
    wpk,
    PASERK_LOCAL_WRAP_PIE_PREFIX,
    WRAPPED_LOCAL_KEY_BYTES,
  );
  const kidBytes = decodePaserkString(kid, PASERK_LID_PREFIX, KEY_ID_BYTES);
  if (wpkBytes === undefined || kidBytes === undefined) {
    throw envelopeError(
      "envelope.cek-json",
      "CEK envelope has malformed wpk/kid",
    );
  }

  // Upstream compares the parsed 33-byte key ids in constant time.
  const expectedKid = decodePaserkString(
    paserkKeyId(key.asBytes()),
    PASERK_LID_PREFIX,
    KEY_ID_BYTES,
  );
  if (expectedKid === undefined || !constantTimeEqual(kidBytes, expectedKid)) {
    throw envelopeError(
      "envelope.mismatched-key",
      "CEK was wrapped under a different key",
    );
  }

  try {
    const cek = pieUnwrapLocalKey(wpk, key.asBytes());
    if (cek.length !== LOCAL_KEY_BYTES) {
      throw envelopeError("envelope.cek", "unwrapped CEK is not 32 bytes");
    }
    return cek;
  } catch (error) {
    if (error instanceof AtuinCryptoError) throw error;
    throw envelopeError("envelope.cek", "failed to unwrap CEK", error);
  }
}

// --- EncryptedBytes (packed storage form) ---------------------------------

const TOKEN_PREFIX = "v4.local.";
const WPK_PREFIX = PASERK_LOCAL_WRAP_PIE_PREFIX;
const KID_PREFIX = PASERK_LID_PREFIX;

function notWireForm(field: "data" | "cek"): AtuinCryptoError {
  return envelopeError(
    "envelope.wire-form",
    `\`${field}\` is not in the PASETO wire form`,
  );
}

function decodeWireSegment(
  text: string,
  prefix: string,
): Uint8Array | undefined {
  if (!text.startsWith(prefix)) return undefined;
  try {
    return base64UrlToBytes(text.slice(prefix.length));
  } catch {
    return undefined;
  }
}

function packCekJson(cekJson: string): Uint8Array | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(cekJson);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const { wpk, kid } = parsed as Record<string, unknown>;
  if (typeof wpk !== "string" || typeof kid !== "string") return undefined;
  const wpkBytes = decodeWireSegment(wpk, WPK_PREFIX);
  const kidBytes = decodeWireSegment(kid, KID_PREFIX);
  if (wpkBytes === undefined || kidBytes === undefined) return undefined;
  const packed = concatBytes(wpkBytes, kidBytes);
  if (packed.length !== CEK_BYTES) return undefined;
  // The JSON must round-trip byte-exactly: field order and whitespace are not
  // ours to normalize (upstream compares the re-serialized string).
  if (unpackCekBytes(packed) !== cekJson) return undefined;
  return packed;
}

function unpackCekBytes(bytes: Uint8Array): string {
  const wpk = bytes.slice(0, WRAPPED_LOCAL_KEY_BYTES);
  const kid = bytes.slice(WRAPPED_LOCAL_KEY_BYTES, CEK_BYTES);
  return (
    `{"wpk":"${WPK_PREFIX}${bytesToBase64Url(wpk)}",` +
    `"kid":"${KID_PREFIX}${bytesToBase64Url(kid)}"}`
  );
}

/**
 * Pack an {@link EncryptedData} into its storage form. Throws
 * `envelope.wire-form` for anything not in the exact canonical wire form.
 */
export function packEncryptedData(data: EncryptedData): EncryptedBytes {
  // Upstream decodes everything after "v4.local." as one base64url string, so
  // a footer segment (or any non-alphabet byte) fails the decode.
  const packedData = data.raw.startsWith(TOKEN_PREFIX)
    ? decodeWireSegment(data.raw.slice(TOKEN_PREFIX.length), "")
    : undefined;
  if (packedData === undefined) throw notWireForm("data");

  const packedCek = packCekJson(data.cek);
  if (packedCek === undefined) throw notWireForm("cek");

  return { data: packedData, cek: packedCek };
}

/** Inverse of {@link packEncryptedData}; the packed form is always valid. */
export function unpackEncryptedData(bytes: EncryptedBytes): EncryptedData {
  if (bytes.cek.length !== CEK_BYTES) {
    throw envelopeError("envelope.wire-form", "packed CEK must be 129 bytes");
  }
  return {
    raw: `${TOKEN_PREFIX}${bytesToBase64Url(bytes.data)}`,
    cek: unpackCekBytes(bytes.cek),
  };
}

// --- Wire JSON -------------------------------------------------------------

/**
 * Serialize to the stable wire form `{"data","content_encryption_key"}`.
 * Field names are a cross-version contract — do not change.
 */
export function encryptedDataToJson(data: EncryptedData): string {
  return `{"data":${JSON.stringify(data.raw)},"content_encryption_key":${JSON.stringify(data.cek)}}`;
}

/**
 * Parse wire JSON, accepting the historical `raw`/`cek` aliases like upstream
 * serde does. Duplicate field names are rejected.
 */
export function encryptedDataFromJson(json: string): EncryptedData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw envelopeError(
      "envelope.json",
      "encrypted data is not valid JSON",
      error,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw envelopeError("envelope.json", "encrypted data is not a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  const raw = pickField(obj, "data", "raw");
  const cek = pickField(obj, "content_encryption_key", "cek");
  if (typeof raw !== "string" || typeof cek !== "string") {
    throw envelopeError(
      "envelope.json",
      "encrypted data fields must be strings",
    );
  }
  return { raw, cek };
}

function pickField(
  obj: Record<string, unknown>,
  canonical: string,
  alias: string,
): unknown {
  const hasCanonical = Object.hasOwn(obj, canonical);
  const hasAlias = Object.hasOwn(obj, alias);
  if (hasCanonical && hasAlias) {
    throw envelopeError(
      "envelope.json",
      `duplicate field: ${canonical}/${alias}`,
    );
  }
  return hasCanonical ? obj[canonical] : obj[alias];
}
