/**
 * Packfile manifest download — the TypeScript mirror of upstream
 * `Keyed::download_packed` + `expand_manifests`
 * (`crates/atuin-sync/src/sync/record-sync-mod.rs` at 18.30.x), installed
 * as the session's `SyncPackfileHooks.download`.
 *
 * For each manifest record in a downloaded packfile page:
 *
 * 1. Parse the manifest (`PackManifestData::parse`) — failures are
 *    permanent: logged as `sync-packfile-unexpandable` and skipped.
 * 2. Skip the blob fetch only when the manifest's whole covered range is
 *    already present locally; the covered records' ids are still returned.
 * 3. Otherwise fetch the blob (`Client::download_packfile`) and unpack it
 *    (`unpack_records`) — API and store failures are transient and abort
 *    the sync as `remote-request`; unpack failures are permanent.
 * 4. Push the unpacked records into the store before the manifest itself
 *    is stored (the session calls this hook ahead of `push_batch`).
 *
 * Manifests in a page expand concurrently, capped at upstream's
 * `MAX_CONCURRENT_PACKFILE_TRANSFERS` (16), with results collected in page
 * order.
 */

import type { AtuinKey } from "../crypto/key";
import { HISTORY_RECORD_TAG } from "../history/record";
import { PackfileUnpackError, unpackPackfileRecords } from "../packfile/blob";
import { PackManifestError, parsePackManifest } from "../packfile/manifest";
import type { RecordsStore, RecordSeriesKey } from "../records/store";
import type { SyncApiClient } from "./client";
import {
  wireRecordToStoreInsert,
  type SyncLog,
  type SyncPackfileHooks,
} from "./session";
import type { SyncRecord } from "./wire";

/** Upstream `MAX_CONCURRENT_PACKFILE_TRANSFERS`. */
const MAX_CONCURRENT_PACKFILE_TRANSFERS = 16;

const MAX_SAFE_IDX = BigInt(Number.MAX_SAFE_INTEGER);

export interface PackfileDownloadDeps {
  client: SyncApiClient;
  store: RecordsStore;
  log?: SyncLog;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Upstream `PackfileDownloadError::is_permanent`. */
function isPermanent(error: unknown): boolean {
  return (
    error instanceof PackManifestError || error instanceof PackfileUnpackError
  );
}

/**
 * Upstream `load_encrypted_packed_records`: the local records inside the
 * manifest's covered range, in idx order — returned as ids when the range
 * is already fully present.
 */
function coveredRecordIds(
  store: RecordsStore,
  series: RecordSeriesKey,
  startIdx: bigint,
  endIdxExclusive: bigint,
  recordCount: bigint,
): string[] {
  // Covered implies `recordCount == present`, a real row count, so the
  // bigint->number conversions below are exact.
  const end = Number(endIdxExclusive);
  return store
    .next(series, Number(startIdx), Number(recordCount))
    .filter((record) => record.idx < end)
    .map((record) => record.id);
}

/**
 * Upstream `Keyed::download_packed` for one manifest record. Returns the
 * ids of every record now present for the covered range — the unpacked
 * ids after a blob fetch, or the pre-existing local ids when the range
 * was already covered.
 */
async function downloadPacked(
  record: SyncRecord,
  key: AtuinKey,
  deps: PackfileDownloadDeps,
): Promise<string[]> {
  const manifest = parsePackManifest(record);

  // Upstream checks coverage on the manifest record's own host against the
  // hardcoded history series (`RecordTag::History`).
  const series: RecordSeriesKey = {
    hostId: record.hostId,
    tag: HISTORY_RECORD_TAG,
  };

  // Local `idx` values are safe integers, so a range reaching past them
  // can never be fully covered — and unpacked records outside that domain
  // fail unpack anyway. Compare in bigint to keep u64 precision.
  const boundsFitStore =
    manifest.startIdx <= MAX_SAFE_IDX &&
    manifest.endIdxExclusive <= MAX_SAFE_IDX + 1n;
  const covered =
    boundsFitStore &&
    BigInt(
      deps.store.countIn(
        series,
        Number(manifest.startIdx),
        Number(manifest.endIdxExclusive),
      ),
    ) === manifest.recordCount;

  if (covered) {
    return coveredRecordIds(
      deps.store,
      series,
      manifest.startIdx,
      manifest.endIdxExclusive,
      manifest.recordCount,
    );
  }

  const blob = await deps.client.downloadPackfile(record.id);
  const unpacked = unpackPackfileRecords(blob, key, record);
  deps.store.pushBatchRows(unpacked.map(wireRecordToStoreInsert));
  return unpacked.map((entry) => entry.id);
}

/**
 * Upstream `expand_manifests`: expand every manifest in `page`, returning
 * the expanded record ids in page order. Permanent failures are logged
 * and skipped; the first transient failure aborts the whole page (and
 * thus the sync, as `remote-request` via the session).
 */
async function expandManifests(
  page: readonly SyncRecord[],
  key: AtuinKey,
  deps: PackfileDownloadDeps,
): Promise<string[]> {
  const ids: string[][] = new Array<string[]>(page.length);
  let cursor = 0;
  let aborted = false;

  async function worker(): Promise<void> {
    for (;;) {
      if (aborted) return;
      const index = cursor;
      cursor += 1;
      if (index >= page.length) return;
      const record = page[index] as SyncRecord;
      try {
        ids[index] = await downloadPacked(record, key, deps);
      } catch (error) {
        if (isPermanent(error)) {
          // Upstream `userio::log::error!("sync-packfile-unexpandable", ...)`.
          deps.log?.(
            "error",
            `sync-packfile-unexpandable manifest=${record.id} ` +
              `host=${record.hostId} idx=${record.idx} ` +
              `error=${errorMessage(error)}`,
          );
          ids[index] = [];
        } else {
          aborted = true;
          throw error;
        }
      }
    }
  }

  const workers = Math.min(MAX_CONCURRENT_PACKFILE_TRANSFERS, page.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return ids.flat();
}

/** Install the packfile download hook on a sync session. */
export function createPackfileDownloadHooks(
  deps: PackfileDownloadDeps,
): SyncPackfileHooks {
  return {
    download: (page, key) => expandManifests(page, key, deps),
  };
}
