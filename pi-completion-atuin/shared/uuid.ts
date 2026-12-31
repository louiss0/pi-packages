/**
 * UUID text helpers — the small slice of `uuid::Uuid` parsing the sync
 * store needs. Upstream stores ids as hyphenated TEXT but parses with
 * `Uuid::from_str`, which accepts hyphenated, simple, urn and braced
 * forms; we accept hyphenated and simple (the only forms Atuin writes or
 * the wire produces) and normalize to hyphenated lowercase.
 */

const UUID_HEX = /^[0-9a-f]{32}$/;

/**
 * Parse UUID text (hyphenated or simple, any case) into the canonical
 * hyphenated lowercase form, or `undefined` when it is not a UUID.
 */
export function uuidHyphenated(value: string): string | undefined {
  const compact = value.replaceAll("-", "").toLowerCase();
  if (!UUID_HEX.test(compact)) return undefined;
  return `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`;
}
