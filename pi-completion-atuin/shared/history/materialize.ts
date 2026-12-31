/**
 * Plaintext materialization of encrypted history records — the TypeScript
 * mirror of upstream `HistoryStore::decode` + `incremental_build`/`build_all`
 * (`crates/atuin-client/src/history/store.rs` at 18.30.x).
 *
 * `records.db` is authoritative; `history.db` is the plaintext projection.
 * Every history-tag record that lands in the store is tracked in a persisted
 * "pending" worklist (kept in `meta.db`) until its plaintext row is applied,
 * so a crash between the record-first write and the plaintext write is
 * recovered by {@link HistoryMaterializer.reconcilePending} — the
 * incremental safe reconciliation the spec requires at startup. Pending ids
 * are removed only after the record is applied (or proven absent/
 * undecodable, matching upstream's skip semantics), so reconciliation is
 * idempotent and never loses a record.
 *
 * Application mirrors upstream `incremental_build`: decoded records are
 * grouped into chunks of at most {@link BUILD_BATCH_SIZE} adjacent same-kind
 * records; each chunk commits in order — creates via `insert or ignore`,
 * deletes via `delete from history where id in (...)`. Records that cannot
 * be decrypted or decoded are skipped with a warning, exactly like upstream
 * `HistoryStore::decode` (a bad record never blocks the rest).
 */

import { decryptSync, recordImplicitAssertion } from "../crypto/envelope";
import type { AtuinKey } from "../crypto/key";
import type { RecordsStore, StoredRecord } from "../records/store";
import type { MetaDb } from "../state/meta";
import { uuidHyphenated } from "../uuid";
import {
  decodeHistoryRecord,
  HISTORY_RECORD_TAG,
  type DecodedHistoryRecord,
} from "./record";
import type { HistoryWriteRow, HistoryWriteStore } from "./writer";

// ---------------------------------------------------------------------------
// Pending worklist (meta.db-backed)
// ---------------------------------------------------------------------------

/** meta.db key holding the JSON array of record ids awaiting materialization. */
export const META_KEY_PENDING_HISTORY = "pi_completion_atuin.history_pending";

/** Defensive bound on the worklist; beyond it oldest ids are dropped with a warning. */
const PENDING_CAP = 100_000;

export type MaterializeLog = (message: string) => void;

function defaultLog(): void {
  /* quiet by default; callers inject a notify-backed logger */
}

/**
 * The set of `records.db` history-record ids whose plaintext projection is
 * not yet confirmed applied. Persisted as a JSON array in `meta.db` so the
 * worklist survives process crashes; updates run inside meta transactions.
 */
export class PendingHistoryRecords {
  constructor(
    private readonly meta: MetaDb,
    private readonly log: MaterializeLog = defaultLog,
  ) {}

  /** All pending record ids (hyphenated UUIDs), insertion order. */
  list(): string[] {
    const raw = this.meta.get(META_KEY_PENDING_HISTORY);
    if (raw === undefined) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((id): id is string => typeof id === "string");
    } catch {
      return [];
    }
  }

  /** Add ids to the worklist (deduplicated, order-preserving). */
  add(ids: readonly string[]): void {
    if (ids.length === 0) return;
    this.meta.transaction(() => {
      const set = new Set(this.list());
      for (const id of ids) set.add(id);
      let out = [...set];
      if (out.length > PENDING_CAP) {
        this.log(
          `pending history worklist exceeded ${PENDING_CAP} entries; dropping oldest`,
        );
        out = out.slice(out.length - PENDING_CAP);
      }
      this.meta.set(META_KEY_PENDING_HISTORY, JSON.stringify(out));
    });
  }

  /** Remove ids from the worklist (already-materialized or absent records). */
  remove(ids: readonly string[]): void {
    if (ids.length === 0) return;
    this.meta.transaction(() => {
      const drop = new Set(ids);
      const kept = this.list().filter((id) => !drop.has(id));
      if (kept.length === 0) {
        this.meta.del(META_KEY_PENDING_HISTORY);
      } else {
        this.meta.set(META_KEY_PENDING_HISTORY, JSON.stringify(kept));
      }
    });
  }

  /** Drop the whole worklist (e.g. logout resets the plaintext projection). */
  clear(): void {
    this.meta.del(META_KEY_PENDING_HISTORY);
  }
}

// ---------------------------------------------------------------------------
// Pending-tracking store wrapper
// ---------------------------------------------------------------------------

/**
 * Wrap a {@link RecordsStore} so every appended `history`-tag record id is
 * added to the pending worklist BEFORE the store write commits. Ordering
 * matters: a crash after the store commit but before materialization still
 * leaves the id pending, while a failed write leaves a phantom id that
 * reconciliation drops (the record is simply absent).
 */
export function createPendingTrackingStore(
  store: RecordsStore,
  pending: PendingHistoryRecords,
): RecordsStore {
  return {
    ...store,
    pushUnique(record) {
      if (record.tag === HISTORY_RECORD_TAG) {
        pending.add([record.id]);
      }
      return store.pushUnique(record);
    },
    pushBatchRows(rows) {
      const ids = rows
        .filter((row) => row.tag === HISTORY_RECORD_TAG)
        .map((row) => row.id);
      if (ids.length > 0) pending.add(ids);
      store.pushBatchRows(rows);
    },
  };
}

// ---------------------------------------------------------------------------
// Materializer
// ---------------------------------------------------------------------------

/** Upstream `BUILD_BATCH_SIZE`: records held per committed chunk. */
const BUILD_BATCH_SIZE = 5000;

export interface HistoryMaterializerDeps {
  records: RecordsStore;
  history: HistoryWriteStore;
  pending: PendingHistoryRecords;
  /** The Atuin encryption key records are sealed under. */
  key: AtuinKey;
  log?: MaterializeLog;
}

export interface MaterializeResult {
  /** Records applied to plaintext (creates inserted, deletes removed). */
  applied: number;
  /**
   * Records not applied: missing, non-history, undecodable, wrong version,
   * or a create superseded by a tombstone in the same applied set.
   */
  skipped: number;
}

type PendingEntry =
  | { kind: "create"; row: HistoryWriteRow }
  | { kind: "delete"; historyId: string };

function entryToWriteRow(
  entry: Extract<DecodedHistoryRecord, { kind: "create" }>["entry"],
): HistoryWriteRow {
  return {
    id: entry.id,
    timestampNs: entry.timestampNs,
    durationNs: entry.durationNs,
    exit: entry.exit,
    command: entry.command,
    cwd: entry.cwd,
    session: entry.session,
    cmdOrigin: entry.cmdOrigin,
    author: entry.author,
    intent: entry.intent,
    deletedAtNs: entry.deletedAtNs,
    shell: entry.shell,
    authorKind: entry.authorKind,
  };
}

/**
 * Decode one stored record into a materialization entry. Mirrors upstream
 * `HistoryStore::decode`: missing records, non-history tags, unknown
 * versions, and decrypt/decode failures all yield `undefined` (skipped),
 * never an error.
 */
function decodeStoredRecord(
  deps: HistoryMaterializerDeps,
  id: string,
): PendingEntry | "missing" | undefined {
  let record: StoredRecord | undefined;
  try {
    record = deps.records.get(id);
  } catch (error) {
    deps.log?.(
      `could not read record ${id} for materialization: ${errorMessage(error)}`,
    );
    return undefined;
  }
  if (record === undefined) return "missing";
  if (record.tag !== HISTORY_RECORD_TAG) return undefined;

  let decoded: DecodedHistoryRecord;
  try {
    const payload = decryptSync(
      record.data,
      deps.key,
      recordImplicitAssertion({
        id: record.id,
        idx: record.idx,
        version: record.version,
        tag: record.tag,
        host: record.hostId,
      }),
    );
    decoded = decodeHistoryRecord(payload, record.version);
  } catch (error) {
    deps.log?.(
      `skipping undecodable history record ${id}: ${errorMessage(error)}`,
    );
    return undefined;
  }

  return decoded.kind === "create"
    ? { kind: "create", row: entryToWriteRow(decoded.entry) }
    : { kind: "delete", historyId: decoded.historyId };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Group decoded entries into chunks of at most {@link BUILD_BATCH_SIZE}
 * adjacent same-kind records — upstream `chunk_by_bounded` keyed on
 * `HistoryRecordKind`.
 */
function chunkEntries(entries: readonly PendingEntry[]): PendingEntry[][] {
  const chunks: PendingEntry[][] = [];
  let current: PendingEntry[] = [];
  let currentKind: PendingEntry["kind"] | undefined;
  for (const entry of entries) {
    if (currentKind !== entry.kind || current.length >= BUILD_BATCH_SIZE) {
      if (current.length > 0) chunks.push(current);
      current = [];
      currentKind = entry.kind;
    }
    current.push(entry);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function applyChunk(
  deps: HistoryMaterializerDeps,
  chunk: readonly PendingEntry[],
): void {
  const kind = chunk[0]?.kind;
  if (kind === "create") {
    deps.history.transaction(() => {
      for (const entry of chunk) {
        if (entry.kind === "create") deps.history.insertOrIgnore(entry.row);
      }
    });
    return;
  }
  if (kind === "delete") {
    const ids = chunk.map((entry) =>
      entry.kind === "delete" ? entry.historyId : "",
    );
    deps.history.deleteRows(ids);
    return;
  }
}

export interface HistoryMaterializer {
  /**
   * Materialize the given record ids in the given order — upstream
   * `HistoryStore::build_all` over `incremental_build`. Successfully
   * processed ids are removed from the pending worklist.
   */
  materializeIds(ids: readonly string[]): Promise<MaterializeResult>;
  /**
   * Incremental safe reconciliation: materialize every pending record id,
   * ordered by `(host, idx)` so each series applies in append order.
   */
  reconcilePending(): Promise<MaterializeResult>;
}

export function createHistoryMaterializer(
  deps: HistoryMaterializerDeps,
): HistoryMaterializer {
  /** Shared pipeline: get → decode → chunked apply → pending removal. */
  async function apply(ids: readonly string[]): Promise<MaterializeResult> {
    const entries: PendingEntry[] = [];
    const processed: string[] = [];
    let applied = 0;
    let skipped = 0;

    for (const id of ids) {
      const decoded = decodeStoredRecord(deps, id);
      if (decoded === "missing") {
        // Nothing stored under this id — drop it from the worklist.
        processed.push(id);
        skipped += 1;
        continue;
      }
      if (decoded === undefined) {
        // Non-history or undecodable: upstream skips these permanently.
        processed.push(id);
        skipped += 1;
        continue;
      }
      entries.push(decoded);
      processed.push(id);
    }

    // Within one applied set a tombstone supersedes any create for the same
    // history id regardless of application order: cross-host `(host, idx)`
    // ordering is not causal, so a delete record can legitimately apply
    // BEFORE the create it supersedes — without this, the create chunk
    // would resurrect a row the tombstone already removed (#64).
    const normalizeId = (value: string): string =>
      uuidHyphenated(value)?.replaceAll("-", "").toLowerCase() ??
      value.toLowerCase();
    const tombstoned = new Set<string>();
    for (const entry of entries) {
      if (entry.kind === "delete") tombstoned.add(normalizeId(entry.historyId));
    }
    const effective = entries.filter(
      (entry) =>
        entry.kind === "delete" || !tombstoned.has(normalizeId(entry.row.id)),
    );
    // Creates suppressed by a same-batch tombstone count as skipped —
    // processed (pending removal below) but deliberately not materialized.
    skipped += entries.length - effective.length;

    for (const chunk of chunkEntries(effective)) {
      applyChunk(deps, chunk);
      applied += chunk.length;
    }

    // Remove every processed id — applied, skipped-as-undecodable, or
    // absent — so reconciliation converges. Store/commit errors above
    // propagate before this point, leaving ids pending for the next run.
    deps.pending.remove(processed);
    return { applied, skipped };
  }

  return {
    materializeIds: (ids) => Promise.resolve().then(() => apply(ids)),

    async reconcilePending() {
      const ids = deps.pending.list();
      if (ids.length === 0) return { applied: 0, skipped: 0 };

      // Order by (host, idx) like upstream's per-series append order; ids
      // whose records are gone sort last and are dropped by `apply`.
      const resolved: { id: string; hostId: string; idx: number }[] = [];
      for (const id of ids) {
        let record: StoredRecord | undefined;
        try {
          record = deps.records.get(id);
        } catch {
          record = undefined;
        }
        resolved.push({
          id,
          hostId: record?.hostId ?? "",
          idx: record?.idx ?? Number.MAX_SAFE_INTEGER,
        });
      }
      resolved.sort((a, b) => {
        if (a.hostId !== b.hostId) return a.hostId < b.hostId ? -1 : 1;
        return a.idx - b.idx;
      });
      return apply(resolved.map((entry) => entry.id));
    },
  };
}
