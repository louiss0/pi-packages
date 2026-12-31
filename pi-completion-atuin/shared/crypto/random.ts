import { randomFillSync } from "node:crypto";

/**
 * Injectable randomness for the crypto envelope. Every function that needs
 * random bytes (key generation, CEK generation, PASETO nonces, PASERK wrap
 * nonces) accepts one of these so tests can script deterministic outputs.
 */
export type RandomBytesFn = (length: number) => Uint8Array;

export function secureRandomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  randomFillSync(out);
  return out;
}
