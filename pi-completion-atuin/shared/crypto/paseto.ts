/**
 * Thin, Atuin-flavored wrapper over `paseto-ts` v4.local symmetric tokens.
 *
 * Upstream (`rusty_paseto` 0.8 via `paseto_v4.rs`) calls
 * `try_decrypt(token, key, None, assertion)`: no footer is ever expected, so a
 * token carrying a non-empty footer is rejected, while a trailing empty
 * segment (`v4.local.<payload>.`) is accepted as no footer. This module
 * mirrors that contract exactly and hides `paseto-ts` quirks (claims
 * validation, payload JSON parsing, lenient base64) behind a small API.
 */

import {
  decrypt as pasetoDecrypt,
  encrypt as pasetoEncrypt,
} from "paseto-ts/v4";

import { base64UrlToBytes } from "./encoding";
import { AtuinCryptoError } from "./errors";
import { paserkLocalString } from "./paserk";

export interface PasetoV4LocalOptions {
  /** Implicit assertion bytes (string is UTF-8 encoded), e.g. record metadata. */
  assertion?: string | Uint8Array | undefined;
  /** Optional footer for encryption only. Atuin record tokens never use one. */
  footer?: string | Uint8Array | undefined;
  /** Injectable CSPRNG for deterministic tests; paseto-ts calls it once. */
  getRandomValues?: ((array: Uint8Array) => Uint8Array) | undefined;
}

export interface PasetoV4LocalDecryptOptions {
  assertion?: string | Uint8Array | undefined;
}

/** nonce(32) || ciphertext(>=0) || tag(32) — minimum legal payload size. */
const MIN_PAYLOAD_BYTES = 64;

function pasetoError(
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

function keyString(key: Uint8Array): string {
  try {
    return paserkLocalString(key);
  } catch (error) {
    throw pasetoError("paseto.key", "invalid v4.local key", error);
  }
}

/**
 * Encrypt `payload` as a PASETO v4.local token. `payload` must be a JSON
 * object (string or UTF-8 bytes) — the same constraint upstream imposes by
 * wrapping record data in `{"data": "<base64url>"}`.
 */
export function encryptV4Local(
  payload: string | Uint8Array,
  key: Uint8Array,
  options?: PasetoV4LocalOptions,
): string {
  const { assertion, footer, getRandomValues } = options ?? {};
  try {
    return pasetoEncrypt(keyString(key), payload, {
      addIat: false,
      addExp: false,
      validatePayload: false,
      ...(assertion !== undefined ? { assertion } : {}),
      ...(footer !== undefined ? { footer } : {}),
      ...(getRandomValues !== undefined ? { getRandomValues } : {}),
    });
  } catch (error) {
    throw pasetoError("paseto.encrypt", "v4.local encryption failed", error);
  }
}

/**
 * Decrypt a PASETO v4.local token. Mirrors upstream `try_decrypt` with no
 * footer: tokens with a non-empty footer segment are rejected, an empty
 * trailing segment is accepted. Returns the parsed JSON payload (`paseto-ts`
 * always JSON-parses; upstream returns the raw string and lets the caller
 * parse — the envelope layer handles the `{"data": ...}` shape).
 */
export function decryptV4Local(
  token: string,
  key: Uint8Array,
  options?: PasetoV4LocalDecryptOptions,
): unknown {
  const parts = token.split(".");
  if (parts.length < 3 || parts.length > 4) {
    throw pasetoError("paseto.malformed", "token must have 3 or 4 segments");
  }
  if (parts[0] !== "v4" || parts[1] !== "local") {
    throw pasetoError("paseto.malformed", "not a v4.local token");
  }
  if (parts.length === 4 && parts[3] !== "") {
    throw pasetoError("paseto.footer", "unexpected non-empty footer");
  }
  // Strict canonical base64url on the payload segment, matching the Rust
  // base64 URL_SAFE_NO_PAD engine upstream (paseto-ts's own decoder is more
  // lenient about padding and trailing bits).
  let payloadBytes: Uint8Array;
  try {
    payloadBytes = base64UrlToBytes(parts[2] ?? "", "paseto.malformed");
  } catch (error) {
    throw pasetoError("paseto.malformed", "invalid payload encoding", error);
  }
  if (payloadBytes.length < MIN_PAYLOAD_BYTES) {
    throw pasetoError(
      "paseto.malformed",
      `payload too short: ${payloadBytes.length} < ${MIN_PAYLOAD_BYTES}`,
    );
  }

  try {
    const { payload } = pasetoDecrypt(keyString(key), token, {
      validatePayload: false,
      ...(options?.assertion !== undefined
        ? { assertion: options.assertion }
        : {}),
    });
    return payload;
  } catch (error) {
    if (error instanceof AtuinCryptoError) throw error;
    throw pasetoError("paseto.decrypt", "v4.local decryption failed", error);
  }
}
