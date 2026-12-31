/**
 * Remote key verification for the legacy login flow, mirroring upstream
 * `verify_key_against_remote` + `SyncSession::keyed(key).key_valid()`
 * (`crates/atuin/src/command/client/account/login.rs`,
 * `crates/atuin-client/src/record/sync/mod.rs`).
 *
 * The remote index (`GET /api/v0/record`) lists every `(host, tag)` series.
 * Verification picks one non-plaintext series, fetches its first record, and
 * tries to decrypt it with the candidate key — the same check upstream runs
 * against the remote index rather than a single local record (a lone corrupt
 * local record must not be mistaken for a wrong key, and vice versa).
 *
 * Verdicts:
 * - `valid` — no encrypted series, an empty series, or the record decrypts.
 * - `wrong-key` — the record decrypt fails (PASETO/CEK errors only).
 * - `unreachable` — any transport, HTTP, version, or shape error. Upstream
 *   treats these as "warn and finalize anyway": a transient outage must not
 *   roll back a successful login.
 */

import { AtuinKey } from "../crypto/key";
import {
  decryptSync,
  encryptedDataFromJson,
  recordImplicitAssertion,
  type EncryptedData,
} from "../crypto/envelope";
import { AtuinCryptoError } from "../crypto/errors";

export type RemoteKeyVerdict = "valid" | "wrong-key" | "unreachable";

export interface RecordSeries {
  host: string;
  tag: string;
}

/**
 * The record-index surface remote key verification needs. Both the legacy
 * client (`Authorization: Token`) and the Hub client (`Authorization:
 * Bearer`) satisfy it — the endpoints and payload shapes are identical.
 */
export interface RemoteRecordClient {
  recordStatus(sessionToken: string): Promise<unknown>;
  recordNext(
    sessionToken: string,
    series: RecordSeries,
    start: number,
    count: number,
  ): Promise<unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse the `{"hosts": {"<host>": {"<tag>": <idx>}}}` record index. Returns
 * `undefined` when the shape is not the expected object-of-objects-of-numbers
 * (upstream would fail deserialization → treated as unreachable).
 */
export function parseRecordStatusIndex(
  json: unknown,
): RecordSeries[] | undefined {
  if (!isPlainObject(json)) return undefined;
  const hosts = json["hosts"];
  if (!isPlainObject(hosts)) return undefined;

  const series: RecordSeries[] = [];
  for (const [host, tags] of Object.entries(hosts)) {
    if (!isPlainObject(tags)) return undefined;
    for (const [tag, idx] of Object.entries(tags)) {
      const n = typeof idx === "bigint" ? Number(idx) : idx;
      if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
        return undefined;
      }
      series.push({ host, tag });
    }
  }
  return series;
}

/**
 * Pick the series to verify against: the first non-`packfile` series in
 * deterministic (host, tag) order. Upstream iterates a HashMap and takes the
 * first non-plaintext tag — any encrypted series proves the key, so a
 * deterministic choice is equivalent.
 */
export function pickVerificationSeries(
  series: readonly RecordSeries[],
): RecordSeries | undefined {
  const encrypted = series
    .filter((s) => s.tag !== "packfile")
    .sort((a, b) =>
      a.host === b.host
        ? a.tag < b.tag
          ? -1
          : a.tag > b.tag
            ? 1
            : 0
        : a.host < b.host
          ? -1
          : 1,
    );
  return encrypted[0];
}

interface ParsedRemoteRecord {
  assertion: string;
  encrypted: EncryptedData;
}

/**
 * Parse one wire record (`{id, idx, host:{id,name?}, version, tag, data}`).
 * Returns `undefined` on any shape problem — upstream fails the whole page
 * deserialization in that case, which maps to the unreachable verdict.
 */
export function parseRemoteRecord(
  json: unknown,
): ParsedRemoteRecord | undefined {
  if (!isPlainObject(json)) return undefined;
  const { id, idx, host, version, tag, data } = json;
  if (typeof id !== "string" || id === "") return undefined;
  const idxNum = typeof idx === "bigint" ? Number(idx) : idx;
  if (
    typeof idxNum !== "number" ||
    !Number.isSafeInteger(idxNum) ||
    idxNum < 0
  ) {
    return undefined;
  }
  if (!isPlainObject(host) || typeof host["id"] !== "string") return undefined;
  if (typeof version !== "string" || typeof tag !== "string") return undefined;
  if (!isPlainObject(data)) return undefined;

  let encrypted: EncryptedData;
  try {
    encrypted = encryptedDataFromJson(JSON.stringify(data));
  } catch {
    return undefined;
  }

  let assertion: string;
  try {
    assertion = recordImplicitAssertion({
      id,
      idx: idxNum,
      version,
      tag,
      host: host["id"],
    });
  } catch {
    return undefined;
  }
  return { assertion, encrypted };
}

/**
 * Verify `key` against the remote store using `sessionToken`. Never throws
 * for transport/server problems — those yield `"unreachable"`.
 */
export async function verifyKeyAgainstRemote(
  client: RemoteRecordClient,
  sessionToken: string,
  key: AtuinKey,
): Promise<RemoteKeyVerdict> {
  let statusJson: unknown;
  try {
    statusJson = await client.recordStatus(sessionToken);
  } catch {
    return "unreachable";
  }

  const index = parseRecordStatusIndex(statusJson);
  if (index === undefined) return "unreachable";

  const series = pickVerificationSeries(index);
  if (series === undefined) return "valid";

  let page: unknown;
  try {
    page = await client.recordNext(sessionToken, series, 0, 1);
  } catch {
    return "unreachable";
  }
  if (!Array.isArray(page)) return "unreachable";
  if (page.length === 0) return "valid";

  const record = parseRemoteRecord(page[0]);
  if (record === undefined) return "unreachable";

  try {
    decryptSync(record.encrypted, key, record.assertion);
    return "valid";
  } catch (error) {
    if (error instanceof AtuinCryptoError) return "wrong-key";
    throw error;
  }
}
