/**
 * Sync wire types and the pure record-index logic — the TypeScript mirror
 * of upstream `atuin-domain::record` (`RecordStatus::diff`, `Diff`,
 * `RecordSeriesKey`) plus the pieces of `sync/mod.rs::operations` that need
 * no I/O.
 *
 * Everything here is deterministic and side-effect free so the golden
 * operation ordering can be tested without a server or a database.
 */

import { encryptedDataFromJson } from "../crypto/envelope";
import {
  compareRecordTags,
  isPlaintextRecordTag,
  PACKFILE_TAG,
} from "../records/tag";
import type {
  RecordSeriesKey,
  RecordStatusIndex,
  StoredRecord,
} from "../records/store";
import { uuidHyphenated } from "../uuid";
import { syncError } from "./errors";
import { jsonValueToString, type JsonValue } from "./json";

/** A record in wire form — identical to the store's decoded row. */
export type SyncRecord = StoredRecord;
export type SyncSeriesKey = RecordSeriesKey;

/** Records per sync page unless overridden or negotiated — upstream `DEFAULT_PAGE_SIZE`. */
export const DEFAULT_PAGE_SIZE = 100;

/** Server capability names (upstream `all-caps.rs`). */
export const CAP_PAGE_SIZE = "sh.atuin.server/records.page_size";
export const CAP_PACKFILE = "sh.atuin.server/records.packfile";

/** One side of a series comparison — upstream `Diff`. */
export interface SyncDiff {
  series: RecordSeriesKey;
  local: number | undefined;
  remote: number | undefined;
}

/** A resolved sync action — upstream `Operation`. */
export type SyncOperation =
  | { kind: "noop"; series: RecordSeriesKey }
  | {
      kind: "upload";
      series: RecordSeriesKey;
      local: number;
      remote: number | undefined;
    }
  | { kind: "download"; series: RecordSeriesKey; remote: number };

/** How sync applies operations — upstream `SyncMode` (`settings-sync.rs`). */
export type SyncMode = "full" | "upload" | "download" | "off";

// ---------------------------------------------------------------------------
// Ordering helpers (upstream `Ord` impls over strings/uuids/tags)
// ---------------------------------------------------------------------------

function compareUtf8(a: string, b: string): number {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.compare(bb);
}

/**
 * Host ids order like upstream `HostId`/`Uuid`: byte order of the UUID,
 * which for the hyphenated lowercase text form is plain lexicographic order.
 * The UTF-8 comparison keeps that true for any stored spelling.
 */
function compareHostIds(a: string, b: string): number {
  return compareUtf8(a, b);
}

function compareNullableIdx(
  a: number | undefined,
  b: number | undefined,
): number {
  // `Option<u64>` ordering: `None < Some(_)`.
  if (a === undefined) return b === undefined ? 0 : -1;
  if (b === undefined) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Upstream `Diff` ordering: `(series, local, remote)`. */
export function compareSyncDiff(a: SyncDiff, b: SyncDiff): number {
  const host = compareHostIds(a.series.hostId, b.series.hostId);
  if (host !== 0) return host;
  const tag = compareRecordTags(a.series.tag, b.series.tag);
  if (tag !== 0) return tag;
  const local = compareNullableIdx(a.local, b.local);
  if (local !== 0) return local;
  return compareNullableIdx(a.remote, b.remote);
}

/**
 * Upstream `operations` sort key: `(kind_rank, host_id, tag_priority, tag)`
 * where `Noop=0`, `Upload=1`, `Download=2`, and downloads of the `packfile`
 * series sort before every other tag of the same host so manifests expand
 * before the loose history they cover.
 */
function operationSortKey(
  op: SyncOperation,
): readonly [number, string, number, string] {
  switch (op.kind) {
    case "noop":
      return [0, op.series.hostId, 0, op.series.tag];
    case "upload":
      return [1, op.series.hostId, 0, op.series.tag];
    case "download":
      return [
        2,
        op.series.hostId,
        op.series.tag === PACKFILE_TAG ? 0 : 1,
        op.series.tag,
      ];
  }
}

function compareSyncOperations(a: SyncOperation, b: SyncOperation): number {
  const ka = operationSortKey(a);
  const kb = operationSortKey(b);
  for (let i = 0; i < 4; i++) {
    const x = ka[i] as string | number;
    const y = kb[i] as string | number;
    const cmp =
      typeof x === "number" && typeof y === "number"
        ? x - y
        : compareUtf8(String(x), String(y));
    if (cmp !== 0) return cmp;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// RecordStatus diff + operation resolution (upstream RecordStatus::diff,
// SyncSession::operations)
// ---------------------------------------------------------------------------

/**
 * Upstream `RecordStatus::diff`: per-series tail comparison producing one
 * `Diff` per `(host, tag)` whose tails differ, sorted by `Diff`'s `Ord`.
 */
export function diffRecordStatus(
  local: RecordStatusIndex,
  remote: RecordStatusIndex,
): SyncDiff[] {
  const diffs: SyncDiff[] = [];

  // First, check whether remote has everything local has.
  for (const [host, tags] of Object.entries(local.hosts)) {
    for (const [tag, idx] of Object.entries(tags)) {
      const remoteIdx = remote.hosts[host]?.[tag];
      if (remoteIdx === idx) continue; // up to date — no diff
      diffs.push({
        series: { hostId: host, tag },
        local: idx,
        remote: remoteIdx,
      });
    }
  }

  // Series the remote knows but local does not — the first pass cannot see them.
  for (const [host, tags] of Object.entries(remote.hosts)) {
    for (const [tag, idx] of Object.entries(tags)) {
      const localTags = local.hosts[host];
      if (localTags !== undefined && Object.hasOwn(localTags, tag)) continue;
      diffs.push({
        series: { hostId: host, tag },
        local: undefined,
        remote: idx,
      });
    }
  }

  diffs.sort(compareSyncDiff);
  return diffs;
}

/**
 * Upstream `SyncSession::operations`: resolve each diff into at most one
 * operation, then sort into the stable golden order. A diff with neither
 * side is a logic error and fails the whole resolution.
 */
export function resolveSyncOperations(
  diffs: readonly SyncDiff[],
): SyncOperation[] {
  const operations: SyncOperation[] = diffs.map((diff) => {
    const { series, local, remote } = diff;
    if (local !== undefined && remote !== undefined) {
      if (local === remote) return { kind: "noop", series };
      return local > remote
        ? { kind: "upload", series, local, remote }
        : { kind: "download", series, remote };
    }
    if (remote !== undefined) {
      return { kind: "download", series, remote };
    }
    if (local !== undefined) {
      return { kind: "upload", series, local, remote: undefined };
    }
    throw syncError(
      "logic",
      "diff has nothing for local or remote - (host, tag) does not exist",
    );
  });
  operations.sort(compareSyncOperations);
  return operations;
}

// ---------------------------------------------------------------------------
// Wire JSON codec (upstream serde `Record<EncryptedData>`)
// ---------------------------------------------------------------------------

function isJsonObject(
  value: JsonValue | undefined,
): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function wireError(message: string): Error {
  return new Error(`invalid sync record wire data: ${message}`);
}

function asString(value: JsonValue | undefined, field: string): string {
  if (typeof value !== "string") {
    throw wireError(`${field} must be a string`);
  }
  return value;
}

function asUuid(value: JsonValue | undefined, field: string): string {
  const text = asString(value, field);
  const parsed = uuidHyphenated(text);
  if (parsed === undefined) {
    throw wireError(`${field} is not a UUID`);
  }
  return parsed;
}

/** `RecordIdx`/`RecordStatus` idx: u64, bounded to the safe-integer range. */
function asIdx(value: JsonValue | undefined, field: string): number {
  let big: bigint;
  if (typeof value === "bigint") {
    big = value;
  } else if (typeof value === "number" && Number.isSafeInteger(value)) {
    big = BigInt(value);
  } else {
    throw wireError(`${field} must be a non-negative integer`);
  }
  if (big < 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw wireError(`${field} is outside the safe integer range`);
  }
  return Number(big);
}

/** `Record::timestamp`: u64 nanoseconds, kept exact as bigint. */
function asTimestampNs(value: JsonValue | undefined): bigint {
  let big: bigint;
  if (typeof value === "bigint") {
    big = value;
  } else if (typeof value === "number" && Number.isInteger(value)) {
    big = BigInt(value);
  } else {
    throw wireError("timestamp must be a non-negative integer");
  }
  if (big < 0n || big > 0xffff_ffff_ffff_ffffn) {
    throw wireError("timestamp is outside the u64 range");
  }
  return big;
}

/**
 * Serialize a record to its upstream JSON wire form. Field order mirrors the
 * serde struct: `id`, `idx`, `host{id,name}`, `timestamp`, `version`, `tag`,
 * `data{data,content_encryption_key}`.
 */
export function recordToJson(record: SyncRecord): string {
  return (
    `{"id":${JSON.stringify(record.id)},"idx":${record.idx},` +
    `"host":{"id":${JSON.stringify(record.hostId)},"name":""},` +
    `"timestamp":${record.timestampNs.toString(10)},` +
    `"version":${JSON.stringify(record.version)},"tag":${JSON.stringify(record.tag)},` +
    `"data":{"data":${JSON.stringify(record.data.raw)},` +
    `"content_encryption_key":${JSON.stringify(record.data.cek)}}}`
  );
}

/**
 * Parse one wire record — upstream `Record<EncryptedData>` deserialization.
 * Unknown fields are ignored (serde default); `host.name` is accepted but
 * discarded (`skip_deserializing` upstream).
 */
export function parseSyncRecord(value: JsonValue): SyncRecord {
  if (!isJsonObject(value)) {
    throw wireError("record is not an object");
  }
  const host = value["host"];
  if (!isJsonObject(host)) {
    throw wireError("host is not an object");
  }
  const data = value["data"];
  if (!isJsonObject(data)) {
    throw wireError("data is not an object");
  }
  // `EncryptedData` accepts the `raw`/`cek` aliases like upstream serde.
  const encrypted = encryptedDataFromJson(jsonValueToString(data));
  return {
    id: asUuid(value["id"], "id"),
    idx: asIdx(value["idx"], "idx"),
    hostId: asUuid(host["id"], "host.id"),
    timestampNs: asTimestampNs(value["timestamp"]),
    version: asString(value["version"], "version"),
    tag: asString(value["tag"], "tag"),
    data: encrypted,
  };
}

/**
 * Parse the `/api/v0/record` index — upstream `RecordStatus`
 * (`{hosts: {<host-uuid>: {<tag>: <idx>}}}`). Host keys must be UUIDs;
 * tag keys are opaque strings (unknown tags pass through untouched).
 */
export function parseRecordStatusIndex(value: JsonValue): RecordStatusIndex {
  if (!isJsonObject(value)) {
    throw wireError("record status is not an object");
  }
  const hostsValue = value["hosts"];
  if (!isJsonObject(hostsValue)) {
    throw wireError("record status lacks a hosts object");
  }
  const index: RecordStatusIndex = { hosts: {} };
  for (const [hostKey, tagsValue] of Object.entries(hostsValue)) {
    const hostId = asUuid(hostKey, "hosts key");
    if (!isJsonObject(tagsValue)) {
      throw wireError(`hosts.${hostKey} is not an object`);
    }
    const tags: Record<string, number> = {};
    for (const [tag, idxValue] of Object.entries(tagsValue)) {
      tags[tag] = asIdx(idxValue, `hosts.${hostKey}.${tag}`);
    }
    index.hosts[hostId] = tags;
  }
  return index;
}

// ---------------------------------------------------------------------------
// Capability value parsers (upstream `get_server::<Cap>` deserialization)
// ---------------------------------------------------------------------------

/**
 * `PageSizeCap` — `{version, page_size}`. Returns the advertised page size,
 * or `undefined` when absent or malformed (upstream `Malformed`/`NotFetched`
 * both collapse to the default at the call site).
 */
export function parsePageSizeCap(
  value: JsonValue | undefined,
): number | undefined {
  if (!isJsonObject(value)) return undefined;
  const pageSize = value["page_size"];
  const n =
    typeof pageSize === "bigint"
      ? pageSize
      : typeof pageSize === "number" && Number.isInteger(pageSize)
        ? BigInt(pageSize)
        : undefined;
  if (n === undefined || n < 0n || n > BigInt(Number.MAX_SAFE_INTEGER)) {
    return undefined;
  }
  return Number(n);
}

/**
 * `PackfileCap` — `{version, record_count}`; only `record_count > 0` enables
 * packfile operations upstream.
 */
export function parsePackfileCap(
  value: JsonValue | undefined,
): { recordCount: number } | undefined {
  if (!isJsonObject(value)) return undefined;
  const recordCount = value["record_count"];
  const n =
    typeof recordCount === "bigint"
      ? recordCount
      : typeof recordCount === "number" && Number.isInteger(recordCount)
        ? BigInt(recordCount)
        : undefined;
  if (n === undefined || n < 0n || n > BigInt(Number.MAX_SAFE_INTEGER)) {
    return undefined;
  }
  return { recordCount: Number(n) };
}

export { isPlaintextRecordTag };
