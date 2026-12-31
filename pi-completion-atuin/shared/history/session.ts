/**
 * Pi-free port of the session-id pieces of Atuin 18.30.x
 * `crates/atuin-client/src/history.rs` (`ShellSession`) and
 * `atuin_common::utils::uuid_v7`.
 *
 * `session-preload` filtering needs the start time embedded in UUIDv1/v6/v7
 * session ids; recording (later tickets) needs the same UUIDv7 generator
 * upstream uses for `ATUIN_SESSION` fallbacks.
 */

import { randomBytes } from "node:crypto";

/** 100-ns intervals between the Gregorian reform and the Unix epoch. */
const GREGORIAN_TO_UNIX_100NS = 0x01b21dd213814000n;
const NANOS_PER_100NS = 100n;

function parseUuidBytes(session: string): Uint8Array | undefined {
  const compact = session.replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(compact)) {
    return undefined;
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Number.parseInt(compact.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * The start time of a shell session id, in Unix nanoseconds — upstream
 * `ShellSession::parse(...).start_unix_nanos()`.
 *
 * Only UUID versions that embed a timestamp yield a value: v1 (Gregorian
 * 100-ns ticks in the time fields), v6 (reordered ticks), and v7 (Unix-ms in
 * the first 48 bits). Anything else — including the stray non-UUID values a
 * user can put in `ATUIN_SESSION` — returns `undefined`, matching upstream's
 * "session has no start time" path where `session-preload` degrades to a
 * plain session match.
 */
export function parseShellSessionStartNs(session: string): bigint | undefined {
  const bytes = parseUuidBytes(session);
  if (bytes === undefined) {
    return undefined;
  }
  const dv = view(bytes);
  const version = (bytes[6]! >> 4) & 0x0f;

  // 60-bit count of 100-ns intervals since 1582-10-15 (UUIDv1 epoch).
  let ticks100ns: bigint | undefined;
  if (version === 1) {
    const low = BigInt(dv.getUint32(0));
    const mid = BigInt(dv.getUint16(4));
    const hi = BigInt(dv.getUint16(6) & 0x0fff);
    ticks100ns = (hi << 48n) | (mid << 32n) | low;
  } else if (version === 6) {
    // v6: the first 48 bits are ticks >> 12, the low 12 tick bits sit behind
    // the version nibble in bytes 6-7.
    const high48 = (BigInt(dv.getUint32(0)) << 16n) | BigInt(dv.getUint16(4));
    const low12 = BigInt(dv.getUint16(6) & 0x0fff);
    ticks100ns = (high48 << 12n) | low12;
  } else if (version === 7) {
    const ms =
      (BigInt(dv.getUint16(0)) << 32n) |
      (BigInt(dv.getUint16(2)) << 16n) |
      BigInt(dv.getUint16(4));
    return ms * 1_000_000n;
  } else {
    return undefined;
  }

  const unix100ns = ticks100ns - GREGORIAN_TO_UNIX_100NS;
  const nanos = unix100ns * NANOS_PER_100NS;
  return nanos;
}

/**
 * Randomness source for `uuidv7`; injectable for deterministic tests.
 * Defaults to `node:crypto.randomBytes`.
 */
export type RandomBytesSource = (size: number) => Uint8Array;

/**
 * UUIDv7 as upstream `atuin_common::utils::uuid_v7` / `Uuid::now_v7`:
 * 48-bit Unix-ms timestamp, version 7, RFC 4122 variant, random remainder.
 * Returned hyphenated lowercase; `ShellSession::parse` accepts both forms.
 */
export function uuidv7(
  now: Date | number = Date.now(),
  random: RandomBytesSource = (size) => randomBytes(size),
): string {
  const ms =
    now instanceof Date ? BigInt(now.getTime()) : BigInt(Math.trunc(now));
  if (ms < 0n || ms > 0xffffffffffffn) {
    throw new RangeError("uuidv7 timestamp out of 48-bit range");
  }
  const bytes = new Uint8Array(16);
  bytes[0] = Number((ms >> 40n) & 0xffn);
  bytes[1] = Number((ms >> 32n) & 0xffn);
  bytes[2] = Number((ms >> 24n) & 0xffn);
  bytes[3] = Number((ms >> 16n) & 0xffn);
  bytes[4] = Number((ms >> 8n) & 0xffn);
  bytes[5] = Number(ms & 0xffn);
  const rand = random(10);
  bytes[6] = 0x70 | (rand[0]! & 0x0f);
  bytes[7] = rand[1]!;
  bytes[8] = 0x80 | (rand[2]! & 0x3f);
  bytes.set(rand.subarray(3, 10), 9);

  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
