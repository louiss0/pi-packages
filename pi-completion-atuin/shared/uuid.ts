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

/**
 * UUID text (hyphenated or simple, any case) -> the 16 raw bytes
 * `Uuid::into_bytes`/`as_bytes` produces, or `undefined` when it is not a
 * UUID. Inverse of the byte->text form used by packfile blob records.
 */
export function uuidBytes(value: string): Uint8Array | undefined {
  const parsed = uuidHyphenated(value);
  if (parsed === undefined) return undefined;
  const compact = parsed.replaceAll("-", "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    out[i] = Number.parseInt(compact.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}
