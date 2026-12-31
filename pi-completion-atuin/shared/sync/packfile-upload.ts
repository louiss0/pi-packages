/**
 * Packfile manifest upload — the TypeScript mirror of the packfile branch
 * of upstream `Keyed::sync_upload` (`crates/atuin-sync/src/sync/mod.rs` at
 * 18.30.x) plus `Client::upload_packfiles`, installed as the session's
 * `SyncPackfileHooks.upload`.
 *
 * For each manifest record in an uploaded packfile page:
 *
 * 1. `pack_records` (`shared/packfile/pack.ts`) — parse the manifest,
 *    load the covered local history records, decrypt them, and seal the
 *    msgpack+zstd blob under the manifest's `PackIA` assertion.
 * 2. `upload_packfiles` — POST the descriptor, PUT the blob to the
 *    presigned URL, and confirm, once per manifest.
 *
 * Every failure — malformed manifest, store read, codec, or transport —
 * aborts the sync as `remote-request` (the session wraps hook errors via
 * `asRemote`), so a corrupt blob is never confirmed and the manifest
 * records are never posted: the sync fails closed rather than leaving the
 * server with a manifest it cannot expand. Upstream interleaves packing
 * and upload through a 16-wide buffer; packing the whole page first is
 * equivalent here because a failed pack prevents every upload, and the
 * per-manifest transfers still run `MAX_CONCURRENT_PACKFILE_UPLOADS`
 * wide.
 */

import type { AtuinKey } from "../crypto/key";
import { packManifestRecord } from "../packfile/pack";
import type { RecordsStore } from "../records/store";
import type { SyncApiClient } from "./client";
import type { SyncPackfileHooks } from "./session";
import type { SyncRecord } from "./wire";

/** Upstream `MAX_CONCURRENT_PACKFILE_UPLOADS`. */
const MAX_CONCURRENT_PACKFILE_UPLOADS = 16;

export interface PackfileUploadDeps {
  client: SyncApiClient;
  store: RecordsStore;
}

/**
 * Upstream `Keyed::sync_upload`'s packfile branch for one page: pack every
 * manifest's covered records, then upload the blobs. The manifest records
 * themselves are posted afterwards by the session's normal `postRecords`
 * path — the hook only moves the blobs.
 */
async function uploadPacked(
  page: readonly SyncRecord[],
  key: AtuinKey,
  deps: PackfileUploadDeps,
): Promise<void> {
  // `pack_records` per manifest — synchronous CPU work (decrypt, msgpack,
  // zstd-12, encrypt); a failure here aborts before any blob moves.
  const packed = page.map((record) =>
    packManifestRecord(record, deps.store, key),
  );

  // `upload_packfiles`: `buffered(MAX_CONCURRENT_PACKFILE_UPLOADS)` — up to
  // 16 transfers in flight; the first failure aborts the page.
  let cursor = 0;
  let aborted = false;

  async function worker(): Promise<void> {
    for (;;) {
      if (aborted) return;
      const index = cursor;
      cursor += 1;
      if (index >= packed.length) return;
      const packfile = packed[index] as (typeof packed)[number];
      try {
        await deps.client.uploadPackfile(
          packfile.manifestId,
          packfile.recordIds,
          packfile.blob,
        );
      } catch (error) {
        aborted = true;
        throw error;
      }
    }
  }

  const workers = Math.min(MAX_CONCURRENT_PACKFILE_UPLOADS, packed.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
}

/** Install the packfile upload hook on a sync session. */
export function createPackfileUploadHooks(
  deps: PackfileUploadDeps,
): SyncPackfileHooks {
  return {
    upload: (page, key) => uploadPacked(page, key, deps),
  };
}
