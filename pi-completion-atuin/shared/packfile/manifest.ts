/**
 * Packfile manifest parsing — the TypeScript mirror of upstream
 * `PackManifestData::parse` / `PackManifestDataV1`
 * (`crates/atuin-client/src/packfile/record.rs` at 18.30.x).
 *
 * A `packfile`-tagged record stores its manifest as plaintext:
 * `data.raw` is `"001"` followed by the serde_json serialization of
 * `{host, tag, start_idx, end_idx}` (u64 fields as bare JSON numbers).
 * Parsing validates the covered range exactly like upstream's
 * `record_count()` check; every failure is permanent — a malformed
 * manifest can never become downloadable.
 */

import { PACKFILE_TAG } from "../records/tag";
import { parseJsonExact, type JsonValue } from "../sync/json";
import { uuidHyphenated } from "../uuid";

/** Upstream `ParsingError` — manifest parse failures are permanent. */
export class PackManifestError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PackManifestError";
  }
}

/** The record fields manifest parsing reads (a `SyncRecord` qualifies). */
export interface PackManifestRecord {
  tag: string;
  data: { raw: string };
}

export interface ParsedPackManifest {
  /** `PackManifestDataV1.host` normalized to hyphenated lowercase. */
  coveredHostId: string;
  /** `PackManifestDataV1.tag` verbatim (any string; `Other` upstream). */
  coveredTag: string;
  /** `start_idx` — inclusive lower bound of the covered history range. */
  startIdx: bigint;
  /** `end_idx + 1` — the half-open end of upstream `range()`. */
  endIdxExclusive: bigint;
  /** `end_idx - start_idx + 1` — upstream `record_count()`, validated. */
  recordCount: bigint;
}

const U64_MAX = (1n << 64n) - 1n;

function fail(message: string): never {
  throw new PackManifestError(message);
}

/** serde u64: an integer in `0..=u64::MAX`, nothing else. */
function asU64(value: JsonValue | undefined, field: string): bigint {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      fail(`manifest ${field} is not a u64`);
    }
    return BigInt(value);
  }
  if (typeof value === "bigint") {
    if (value < 0n || value > U64_MAX) {
      fail(`manifest ${field} is not a u64`);
    }
    return value;
  }
  return fail(`manifest ${field} is not a u64`);
}

/**
 * serde `HostId`: a UUID in any of `Uuid::parse_str`'s forms — simple,
 * hyphenated, `urn:uuid:`-prefixed, or braced — normalized to the
 * hyphenated lowercase text form the store uses.
 */
function asHostId(value: JsonValue | undefined): string {
  if (typeof value !== "string") {
    fail("manifest host is not a string");
  }
  let text = value;
  if (text.startsWith("urn:uuid:")) {
    text = text.slice("urn:uuid:".length);
  }
  if (text.startsWith("{") && text.endsWith("}")) {
    text = text.slice(1, -1);
  }
  const normalized = uuidHyphenated(text);
  if (normalized === undefined) {
    fail("manifest host is not a UUID");
  }
  return normalized;
}

/** serde `RecordTag`: any string deserializes (`Other` for unknown names). */
function asTag(value: JsonValue | undefined): string {
  if (typeof value !== "string") {
    fail("manifest tag is not a string");
  }
  return value;
}

/**
 * Upstream `PackManifestData::parse`: wrong tag, missing `001` prefix, or a
 * malformed/invalid body all fail — the caller treats them as permanent.
 */
export function parsePackManifest(
  record: PackManifestRecord,
): ParsedPackManifest {
  if (record.tag !== PACKFILE_TAG) {
    throw new PackManifestError(
      `record tag ${JSON.stringify(record.tag)} is not a packfile tag`,
    );
  }

  const raw = record.data.raw;
  // The first three bytes are reserved for the manifest version.
  if (!raw.startsWith("001")) {
    throw new PackManifestError("manifest body lacks the 001 version prefix");
  }

  let body: JsonValue;
  try {
    body = parseJsonExact(raw.slice(3));
  } catch (error) {
    throw new PackManifestError("manifest body is not valid JSON", {
      cause: error,
    });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    fail("manifest body is not a JSON object");
  }
  const obj = body as { [key: string]: JsonValue };

  const coveredHostId = asHostId(obj["host"]);
  const coveredTag = asTag(obj["tag"]);
  const startIdx = asU64(obj["start_idx"], "start_idx");
  const endIdx = asU64(obj["end_idx"], "end_idx");

  // Upstream validates the range via `record_count()` — an inverted range
  // (`end_idx < start_idx`) is a parse failure.
  if (endIdx < startIdx) {
    fail(`invalid manifest range: ${startIdx} < ${endIdx}`);
  }

  return {
    coveredHostId,
    coveredTag,
    startIdx,
    endIdxExclusive: endIdx + 1n,
    recordCount: endIdx - startIdx + 1n,
  };
}
