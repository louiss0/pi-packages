/**
 * Shared wall-clock helpers. `Date.now()` returns MILLISECONDS; every
 * history timestamp in this package is unix NANOSECONDS, so the conversion
 * factor is `1_000_000n` — never `1_000_000_000n` (that is ns per second,
 * correct only for ns→s division).
 */

/** Nanoseconds per millisecond — the `Date.now()` → ns conversion factor. */
export const NANOS_PER_MS = 1_000_000n;

/** Convert a millisecond epoch timestamp to nanoseconds. */
export function nsFromMs(ms: number): bigint {
  return BigInt(ms) * NANOS_PER_MS;
}

/** Current wall-clock time in unix nanoseconds. */
export function nowNs(): bigint {
  return nsFromMs(Date.now());
}
