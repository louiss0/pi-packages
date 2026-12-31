/**
 * The loose-record sync state machine — the TypeScript mirror of upstream
 * `crates/atuin-sync/src/sync/mod.rs` (`SyncSession` + `Keyed`).
 *
 * Flow (upstream `Keyed::sync`):
 *
 * 1. `diff()` — local `records.db` status vs remote `/api/v0/record` index.
 * 2. `keyValidAgainst(remoteIndex)` — decrypt-sample the remote's first
 *    encrypted record; any failure is `wrong-key` and fails the sync closed.
 * 3. `operations(diffs)` — resolve to the golden `(kind, host, tag)` order.
 * 4. `syncRemote(ops)` — per operation: `syncUpload` pages `store.next`
 *    upward posting each page; `syncDownload` finds the first local gap
 *    (stepping over holes the server cannot fill via `firstFetchable`),
 *    plans `page_size` chunks, and stores each fetched page.
 *
 * Packfile (`tag == "packfile"`) operations run only when the server
 * advertises `sh.atuin.server/records.packfile` with `record_count > 0`
 * *and* the matching hook is installed — manifest packing/expansion is
 * #65/#66 scope, so by default packfile series are skipped while loose
 * history still syncs, exactly like an old upstream client.
 */

import type { AtuinKey } from "../crypto/key";
import {
  decryptSync,
  packEncryptedData,
  recordImplicitAssertion,
} from "../crypto/envelope";
import { isPlaintextRecordTag, PACKFILE_TAG } from "../records/tag";
import type {
  RecordSeriesKey,
  RecordStatusIndex,
  RecordsStore,
  StoreRecordInsert,
} from "../records/store";
import type { SyncApiClient } from "./client";
import {
  DISABLED_MESSAGE,
  SyncError,
  syncError,
  WRONG_KEY_MESSAGE,
} from "./errors";
import {
  CAP_PACKFILE,
  CAP_PAGE_SIZE,
  DEFAULT_PAGE_SIZE,
  diffRecordStatus,
  parsePackfileCap,
  parsePageSizeCap,
  resolveSyncOperations,
  type SyncDiff,
  type SyncMode,
  type SyncOperation,
  type SyncRecord,
} from "./wire";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type { SyncMode };

/** Optional progress channel; upstream logs via `userio`/`tracing`. */
export type SyncLog = (
  level: "debug" | "info" | "warn" | "error",
  message: string,
) => void;

/**
 * Packfile support hooks — the #65/#66 seam. Both are only invoked for
 * `tag == "packfile"` series after the server cap check passes.
 */
export interface SyncPackfileHooks {
  /**
   * Upstream `pack_records` + `Client::upload_packfiles` for one page of
   * manifest records: pack each manifest's covered records into a blob and
   * upload it. The manifest records themselves are still posted afterwards
   * by the normal upload path. `key` is the session key.
   */
  upload?(page: SyncRecord[], key: AtuinKey): Promise<void>;
  /**
   * Upstream `expand_manifests` for one page of manifest records: download
   * and unpack each manifest's blob into the covered history records and
   * return the ids of every record now present (expanded ids first, like
   * upstream's `ret`). Manifests that can never expand should be logged and
   * skipped inside the hook rather than thrown. Thrown errors abort the sync
   * as `remote-request`, matching upstream's transient classification.
   */
  download?(page: SyncRecord[], key: AtuinKey): Promise<string[]>;
}

export interface SyncSessionOptions {
  client: SyncApiClient;
  store: RecordsStore;
  /** Upstream `with_mode`; defaults to `"full"`. */
  mode?: SyncMode;
  /** Upstream `with_page_size` — overrides capability negotiation. */
  pageSize?: number;
  packfiles?: SyncPackfileHooks;
  log?: SyncLog;
}

export interface SyncRemoteResult {
  /** Records uploaded across all upload operations. */
  uploaded: number;
  /** Ids of records downloaded (and packfile-expanded) across operations. */
  downloaded: string[];
}

export interface SyncDiffResult {
  diffs: SyncDiff[];
  remoteIndex: RecordStatusIndex;
}

export interface KeyedSyncSession {
  /** Upstream `Keyed::key_valid` — the eagerly-started key check. */
  keyValid(): Promise<SyncError | undefined>;
  /** Upstream `Keyed::key_valid_against`. */
  keyValidAgainst(
    remoteIndex: RecordStatusIndex,
  ): Promise<SyncError | undefined>;
  /** Upstream `Keyed::sync_upload`. */
  syncUpload(
    series: RecordSeriesKey,
    local: number,
    remote: number | undefined,
  ): Promise<number>;
  /** Upstream `Keyed::sync_download`. */
  syncDownload(series: RecordSeriesKey, remote: number): Promise<string[]>;
  /** Upstream `Keyed::sync_remote`. */
  syncRemote(operations: readonly SyncOperation[]): Promise<SyncRemoteResult>;
  /** Upstream `Keyed::sync`. */
  sync(): Promise<SyncRemoteResult>;
}

export interface SyncSession {
  /** Upstream `SyncSession::record_status`. */
  recordStatus(): Promise<RecordStatusIndex>;
  /** Upstream `SyncSession::diff`. */
  diff(): Promise<SyncDiffResult>;
  /** Upstream `SyncSession::operations` (pure; throws on a broken diff). */
  operations(diffs: readonly SyncDiff[]): SyncOperation[];
  /** Upstream `SyncSession::get_page_size`. */
  getPageSize(): Promise<number>;
  /** Upstream `check_encryption_key` / `check_key_against_index`. */
  checkEncryptionKey(
    key: AtuinKey,
    remoteIndex?: RecordStatusIndex,
  ): Promise<SyncError | undefined>;
  /** Upstream `SyncSession::keyed`. */
  keyed(key: AtuinKey): KeyedSyncSession;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

const utf8Encoder = new TextEncoder();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Any client failure surfaces as `remote-request` (upstream `RemoteRequestError`). */
function asRemote(error: unknown): SyncError {
  if (error instanceof SyncError) return error;
  return syncError("remote-request", errorMessage(error), error);
}

/** Any store failure surfaces as `local-store` (upstream `LocalStoreError`). */
function asLocalStore(error: unknown): SyncError {
  if (error instanceof SyncError && error.kind === "local-store") return error;
  return syncError("local-store", errorMessage(error), error);
}

/**
 * Upstream `stored_columns` for a wire record: plaintext tags store their
 * strings as UTF-8 bytes; everything else stores packed `EncryptedBytes`.
 * Exported for the packfile download hook, which stores unpacked records
 * through the same conversion.
 */
export function wireRecordToStoreInsert(record: SyncRecord): StoreRecordInsert {
  let data: Uint8Array;
  let cek: Uint8Array;
  if (isPlaintextRecordTag(record.tag)) {
    data = utf8Encoder.encode(record.data.raw);
    cek = utf8Encoder.encode(record.data.cek);
  } else {
    let packed;
    try {
      packed = packEncryptedData(record.data);
    } catch (error) {
      throw asLocalStore(error);
    }
    data = packed.data;
    cek = packed.cek;
  }
  return {
    id: record.id,
    idx: record.idx,
    host: record.hostId,
    tag: record.tag,
    timestampNs: record.timestampNs,
    version: record.version,
    data,
    cek,
  };
}

/**
 * `(start..end)` chunked into `size`-wide ranges — upstream
 * `RangeExt::chunks` (`Chunks`). `size` is always >= 1 here.
 */
function rangeChunks(
  start: number,
  end: number,
  size: number,
): { start: number; end: number }[] {
  const chunks: { start: number; end: number }[] = [];
  let cursor = start;
  while (cursor < end) {
    const stop = Math.min(cursor + size, end);
    chunks.push({ start: cursor, end: stop });
    cursor = stop;
  }
  return chunks;
}

/** All `(host, tag)` series with a deterministic order for sampling. */
function sortedSeries(index: RecordStatusIndex): RecordSeriesKey[] {
  const series: RecordSeriesKey[] = [];
  for (const [hostId, tags] of Object.entries(index.hosts)) {
    for (const tag of Object.keys(tags)) {
      series.push({ hostId, tag });
    }
  }
  series.sort((a, b) => {
    if (a.hostId !== b.hostId) return a.hostId < b.hostId ? -1 : 1;
    if (a.tag !== b.tag) {
      const ba = Buffer.from(a.tag, "utf8");
      const bb = Buffer.from(b.tag, "utf8");
      return ba.compare(bb);
    }
    return 0;
  });
  return series;
}

export function createSyncSession(options: SyncSessionOptions): SyncSession {
  const { client, store } = options;
  const mode: SyncMode = options.mode ?? "full";
  const pageSizeOverride = options.pageSize;
  const packfiles = options.packfiles;
  const log: SyncLog = options.log ?? (() => undefined);

  if (
    pageSizeOverride !== undefined &&
    (!Number.isSafeInteger(pageSizeOverride) || pageSizeOverride < 1)
  ) {
    throw syncError(
      "logic",
      `page size must be a positive integer, got ${pageSizeOverride}`,
    );
  }

  /** Upstream `get_page_size`: override wins; else the negotiated cap. */
  async function getPageSize(): Promise<number> {
    if (pageSizeOverride !== undefined) return pageSizeOverride;
    try {
      const cap = parsePageSizeCap(
        await client.getServerCapability(CAP_PAGE_SIZE),
      );
      // `NonZeroU64::new(cap.page_size)`: zero and malformed fall back.
      if (cap !== undefined && cap > 0) return cap;
    } catch {
      // `get_server` errors (NotFetched/Malformed) collapse to the default.
    }
    return DEFAULT_PAGE_SIZE;
  }

  // --- Key check ------------------------------------------------------------

  /**
   * Upstream `check_key_against_index`: fetch the first record of the first
   * non-plaintext series and try to decrypt it. Any decrypt failure means
   * the key does not match the remote — fail closed with `wrong-key`.
   */
  async function checkKeyAgainstIndex(
    key: AtuinKey,
    remoteIndex: RecordStatusIndex,
  ): Promise<SyncError | undefined> {
    const sample = sortedSeries(remoteIndex).find(
      // Plaintext series (packfile manifests) would fail decryption with any
      // key, so they can't check whether the local key matches the remote.
      (series) => !isPlaintextRecordTag(series.tag),
    );
    if (sample === undefined) return undefined;

    let record: SyncRecord | undefined;
    try {
      record = await client.records(sample).firstFrom(0);
    } catch (error) {
      return asRemote(error);
    }
    if (record === undefined) return undefined;

    try {
      decryptSync(
        record.data,
        key,
        recordImplicitAssertion({
          id: record.id,
          idx: record.idx,
          version: record.version,
          tag: record.tag,
          host: record.hostId,
        }),
      );
    } catch {
      return new SyncError("wrong-key", WRONG_KEY_MESSAGE);
    }
    return undefined;
  }

  /** Upstream `check_encryption_key`: fetch the index unless given one. */
  async function checkEncryptionKey(
    key: AtuinKey,
    remoteIndex?: RecordStatusIndex,
  ): Promise<SyncError | undefined> {
    let index = remoteIndex;
    if (index === undefined) {
      try {
        index = await client.recordStatus();
      } catch (error) {
        return asRemote(error);
      }
    }
    return checkKeyAgainstIndex(key, index);
  }

  // --- Diff -----------------------------------------------------------------

  async function recordStatus(): Promise<RecordStatusIndex> {
    try {
      return await client.recordStatus();
    } catch (error) {
      throw asRemote(error);
    }
  }

  async function diff(): Promise<SyncDiffResult> {
    let localIndex: RecordStatusIndex;
    try {
      localIndex = store.status();
    } catch (error) {
      throw asLocalStore(error);
    }
    const remoteIndex = await recordStatus();
    return { diffs: diffRecordStatus(localIndex, remoteIndex), remoteIndex };
  }

  function operations(diffs: readonly SyncDiff[]): SyncOperation[] {
    return resolveSyncOperations(diffs);
  }

  // --- Upload ----------------------------------------------------------------

  /**
   * Upstream `Keyed::sync_upload`: page `store.next` upward from the first
   * record the remote lacks and POST each page. Packfile pages first run the
   * upload hook (blob packing is #66); without it the op is unreachable via
   * `syncRemote` and fails closed here.
   */
  async function syncUpload(
    key: AtuinKey,
    series: RecordSeriesKey,
    local: number,
    remote: number | undefined,
  ): Promise<number> {
    const pageSize = await getPageSize();
    const firstMissingRemote = remote === undefined ? 0 : remote + 1;
    const expected = Math.max(0, local + 1 - firstMissingRemote);
    let nextIdx = firstMissingRemote;
    let uploaded = 0;

    log(
      "info",
      `sync-upload-start count=${expected} host=${series.hostId} tag=${series.tag}`,
    );

    while (nextIdx <= local) {
      let page;
      try {
        page = store.next(series, nextIdx, pageSize);
      } catch (error) {
        log("error", `failed to read upload page: ${errorMessage(error)}`);
        throw asLocalStore(error);
      }
      const last = page[page.length - 1];
      if (last === undefined) break;
      nextIdx = last.idx + 1;

      if (series.tag === PACKFILE_TAG) {
        if (packfiles?.upload === undefined) {
          throw syncError(
            "logic",
            "packfile upload requires packfile support (#66)",
          );
        }
        try {
          await packfiles.upload(page, key);
        } catch (error) {
          log("error", `failed to pack packfile: ${errorMessage(error)}`);
          throw asRemote(error);
        }
      }

      try {
        await client.postRecords(page);
      } catch (error) {
        log("error", `failed to post records: ${errorMessage(error)}`);
        throw asRemote(error);
      }

      uploaded += page.length;
    }

    return uploaded;
  }

  // --- Download ---------------------------------------------------------------

  /**
   * Upstream `first_fetchable`: the first index at/after `gap` that we lack
   * and the server has, if any. Steps over holes the server cannot fill.
   */
  async function firstFetchable(
    series: RecordSeriesKey,
    gap: number,
  ): Promise<number | undefined> {
    let current = gap;
    for (;;) {
      let first;
      try {
        first = await client.records(series).firstFrom(current);
      } catch (error) {
        throw asRemote(error);
      }
      if (first === undefined) return undefined;
      // `<` only if the server ignores `start`; settle on `current` rather
      // than loop on it.
      if (first.idx <= current) return current;

      let nextGap;
      try {
        nextGap = store.firstGap(series, first.idx);
      } catch (error) {
        throw asLocalStore(error);
      }
      // The server just returned `first.idx`, so if we lack it, it's fetchable.
      if (nextGap === first.idx) return nextGap;
      current = nextGap;
    }
  }

  async function fetchRecordsPage(
    series: RecordSeriesKey,
    start: number,
    count: number,
  ): Promise<SyncRecord[]> {
    try {
      return await client.records(series).fetchPage(start, count);
    } catch (error) {
      throw asRemote(error);
    }
  }

  /**
   * Store one fetched page: expand packfile manifests first (their covered
   * history must land before the manifest itself), then `push_batch`.
   * Mirrors the per-page body of upstream `download_pages`.
   */
  async function handleDownloadedPage(
    key: AtuinKey,
    series: RecordSeriesKey,
    page: SyncRecord[],
    ret: string[],
  ): Promise<void> {
    if (series.tag === PACKFILE_TAG && packfiles?.download !== undefined) {
      let expanded: string[];
      try {
        expanded = await packfiles.download(page, key);
      } catch (error) {
        throw asRemote(error);
      }
      ret.push(...expanded);
    }
    // Without the hook, manifests are stored opaquely — valid records whose
    // covered history also arrives via the loose series (#65 expands them).

    let rows: StoreRecordInsert[];
    try {
      rows = page.map(wireRecordToStoreInsert);
    } catch (error) {
      throw asLocalStore(error);
    }
    try {
      store.pushBatchRows(rows);
    } catch (error) {
      throw asLocalStore(error);
    }
    for (const record of page) ret.push(record.id);
  }

  /**
   * Upstream `download_pages` over a chunk plan. Pages are fetched in chunk
   * order (upstream prefetches eight at a time; the stored result is
   * identical). A short page mid-plan drops to the serial recovery path so
   * no records are skipped.
   */
  async function downloadPages(
    key: AtuinKey,
    series: RecordSeriesKey,
    chunks: { start: number; end: number }[],
    pageSize: number,
  ): Promise<string[]> {
    const ret: string[] = [];
    if (chunks.length === 0) return ret;

    let progress = 0;
    let shortPage = false;
    let index = 0;
    for (; index < chunks.length; index++) {
      const chunk = chunks[index] as { start: number; end: number };
      const width = chunk.end - chunk.start;
      const page = await fetchRecordsPage(series, chunk.start, width);
      if (page.length === 0) return ret;
      progress += page.length;
      await handleDownloadedPage(key, series, page, ret);
      if (page.length < width) {
        shortPage = true;
        break;
      }
    }

    if (shortPage) {
      // Serial recovery from real progress — upstream `stream::unfold`.
      const planEnd = (chunks[chunks.length - 1] as { end: number }).end;
      let cursor = (chunks[0] as { start: number }).start + progress;
      while (cursor < planEnd) {
        const stop = Math.min(cursor + pageSize, planEnd);
        const page = await fetchRecordsPage(series, cursor, stop - cursor);
        if (page.length === 0) break;
        cursor += page.length;
        await handleDownloadedPage(key, series, page, ret);
      }
    }

    return ret;
  }

  /** Upstream `Keyed::sync_download`. */
  async function syncDownload(
    key: AtuinKey,
    series: RecordSeriesKey,
    remote: number,
  ): Promise<string[]> {
    const pageSize = await getPageSize();

    // The first missing local index — an interior hole, not just head+1.
    let firstMissingLocal: number;
    try {
      firstMissingLocal = store.firstGap(series, 0);
    } catch (error) {
      throw asLocalStore(error);
    }

    let latest: number | undefined;
    try {
      latest = store.lastIdx(series.hostId, series.tag);
    } catch (error) {
      throw asLocalStore(error);
    }

    let start = firstMissingLocal;
    if (latest !== undefined && firstMissingLocal < latest) {
      log(
        "warn",
        `first missing record index is ${firstMissingLocal}, but latest record is ${latest}`,
      );
      // `None`: the server holds nothing from the hole up — nothing to fetch.
      start = (await firstFetchable(series, firstMissingLocal)) ?? remote + 1;
    }

    const expected = Math.max(0, remote + 1 - start);
    log(
      "info",
      `sync-download-start count=${expected} host=${series.hostId} tag=${series.tag}`,
    );

    const chunks = rangeChunks(start, start + expected, pageSize);
    return downloadPages(key, series, chunks, pageSize);
  }

  // --- Remote application ------------------------------------------------------

  /** Upstream `Keyed::sync_remote`. */
  async function syncRemote(
    key: AtuinKey,
    operations: readonly SyncOperation[],
  ): Promise<SyncRemoteResult> {
    let uploaded = 0;
    const downloaded: string[] = [];

    const packfileCap = parsePackfileCap(
      await client.getServerCapability(CAP_PACKFILE).catch(() => undefined),
    );
    const packfileCapOk =
      packfileCap !== undefined && packfileCap.recordCount > 0;

    for (const op of operations) {
      if (op.kind === "upload") {
        if (
          op.series.tag === PACKFILE_TAG &&
          !(packfileCapOk && packfiles?.upload !== undefined)
        ) {
          log(
            "debug",
            "server does not advertise PackfileCap or packfile upload is unsupported; " +
              "skipping packfile upload op, loose history covers it",
          );
          continue;
        }
        uploaded += await syncUpload(key, op.series, op.local, op.remote);
      } else if (op.kind === "download") {
        if (
          op.series.tag === PACKFILE_TAG &&
          !(packfileCapOk && packfiles?.download !== undefined)
        ) {
          log(
            "debug",
            "server does not advertise PackfileCap or packfile download is unsupported; " +
              "skipping packfile download op, loose history covers it",
          );
          continue;
        }
        downloaded.push(...(await syncDownload(key, op.series, op.remote)));
      }
      // `noop` — nothing to do.
    }

    return { uploaded, downloaded };
  }

  // --- Session surface ---------------------------------------------------------

  return {
    recordStatus,
    diff,
    operations,

    getPageSize,

    checkEncryptionKey,

    keyed(key) {
      // Upstream `MutEagerFutureCell`: the check starts eagerly at `keyed()`
      // and `key_valid_against` overwrites the cached verdict.
      let keyCheck: Promise<SyncError | undefined> = checkEncryptionKey(key);
      const session: KeyedSyncSession = {
        keyValid: () => keyCheck,
        async keyValidAgainst(remoteIndex) {
          const verdict = await checkKeyAgainstIndex(key, remoteIndex);
          keyCheck = Promise.resolve(verdict);
          return verdict;
        },
        syncUpload: (series, local, remote) =>
          syncUpload(key, series, local, remote),
        syncDownload: (series, remote) => syncDownload(key, series, remote),
        syncRemote: (ops) => syncRemote(key, ops),
        /** Upstream `Keyed::sync`. */
        async sync() {
          if (mode === "off") {
            throw new SyncError("disabled", DISABLED_MESSAGE);
          }

          const { diffs, remoteIndex } = await diff();

          // `key_valid_against` also refreshes the cached verdict, like upstream.
          const keyError = await session.keyValidAgainst(remoteIndex);
          if (keyError !== undefined) throw keyError;

          let ops = resolveSyncOperations(diffs);
          // Upstream `operations.retain` per mode; `noop` always survives.
          if (mode === "upload") {
            ops = ops.filter((op) => op.kind !== "download");
          } else if (mode === "download") {
            ops = ops.filter((op) => op.kind !== "upload");
          }
          return syncRemote(key, ops);
        },
      };
      return session;
    },
  };
}
