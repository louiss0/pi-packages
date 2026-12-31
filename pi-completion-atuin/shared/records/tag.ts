/**
 * Record-tag domain helpers — the TypeScript mirror of upstream
 * `atuin-domain::record::RecordTag` (`record/tag.rs`).
 *
 * Tags are opaque strings on the wire and in `records.db`; the upstream
 * enum collapses every unknown name into `RecordTag::Other(String)` and
 * every known name back to its canonical string, so a string tag round-
 * trips byte-for-byte. Sync therefore treats all tags — including tags
 * this build does not know — as opaque-but-encrypted series members.
 */

/** The only plaintext tag upstream: `RecordTag::Packfile`. */
export const PACKFILE_TAG = "packfile";

/**
 * Upstream `RecordTag::is_plaintext` — only `packfile` records are stored
 * unencrypted (their `data` is the manifest JSON, `cek` is empty).
 */
export function isPlaintextRecordTag(tag: string): boolean {
  return tag === PACKFILE_TAG;
}

function compareUtf8(a: string, b: string): number {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.compare(bb);
}

/**
 * Upstream `RecordTag` ordering: `as_str()` byte order, then variant rank.
 * For wire-parsed tags the string is the identity, so equal strings imply
 * equal variants and the rank tiebreak is unreachable — a plain UTF-8 byte
 * comparison is exact.
 */
export function compareRecordTags(a: string, b: string): number {
  return compareUtf8(a, b);
}
