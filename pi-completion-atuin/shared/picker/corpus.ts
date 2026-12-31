/**
 * Pi-free picker corpus builder (issue #63).
 *
 * Scans the FULL local non-deleted history corpus — `iterateEntries` with
 * no `limit`/`offset`, so nothing is silently capped — in chunks that yield
 * to the event loop between batches, keeping the UI responsive on large
 * databases. An `AbortSignal` cancels the scan between chunks.
 *
 * Initial ordering is the spec's cwd-boosted frecency: per-command run
 * stats (`queryCommandStats`, itself an unbounded `GROUP BY`) are scored
 * with the same frecency port the inline completion uses, every execution
 * row inherits its command's score, and rows sort by score desc → run
 * timestamp desc → id for a deterministic total order.
 */

import { scoreCommandStats } from "../history/frecency";
import { nowNs as wallClockNowNs } from "../time";
import type {
  AtuinHistoryStore,
  AtuinFilterMode,
  FrecencyMultipliers,
  HistoryQueryContext,
} from "../history/types";
import { buildPickerRow, type PickerRow } from "./rows";

/** The filter-scoped corpus query the picker scans. */
export interface PickerCorpusQuery {
  context: HistoryQueryContext;
  modes: readonly AtuinFilterMode[];
}

/** The loaded picker corpus: rows plus id indexes for O(1) lookup. */
export interface PickerCorpus {
  /** All execution rows in initial display order. */
  rows: PickerRow[];
  /** Row id → row. */
  byId: ReadonlyMap<string, PickerRow>;
  /** Row ids in initial display order — the picker's `items` array. */
  ids: string[];
}

export interface BuildPickerCorpusOptions {
  /** Evaluation instant for recency decay; defaults to the wall clock. */
  nowNs?: bigint;
  /** Cwd-boost multiplier; defaults to the shared default (2). */
  cwdBoost?: number;
  /** Upstream `search.*_score_multiplier` settings. */
  frecencyMultipliers?: FrecencyMultipliers;
  /** Rows decoded per event-loop yield; defaults to 512. */
  chunkSize?: number;
  /** Event-loop yield between chunks; defaults to `setImmediate`. */
  yieldToEventLoop?: () => Promise<void>;
  /** Cancels the scan between chunks. */
  signal?: AbortSignal;
}

/** Thrown when the corpus scan is cancelled via `options.signal`. */
export class PickerCorpusCancelled extends Error {
  constructor() {
    super("picker corpus scan cancelled");
    this.name = "PickerCorpusCancelled";
  }
}

function defaultYield(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function compareRows(a: PickerRow, b: PickerRow): number {
  if (a.score !== b.score) {
    return b.score - a.score;
  }
  if (a.timestampNs !== b.timestampNs) {
    return a.timestampNs > b.timestampNs ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Load the picker corpus: per-command frecency stats first (one aggregate
 * query), then a chunked, cancellable stream of every matching execution.
 * Resolves to rows sorted for initial display; the corpus itself is never
 * truncated.
 */
export async function buildPickerCorpus(
  store: AtuinHistoryStore,
  query: PickerCorpusQuery,
  options: BuildPickerCorpusOptions = {},
): Promise<PickerCorpus> {
  const nowNs = options.nowNs ?? wallClockNowNs();
  const chunkSize = Math.max(1, options.chunkSize ?? 512);
  const yieldToEventLoop = options.yieldToEventLoop ?? defaultYield;
  const signal = options.signal;
  // A call (not a narrowed property read) so the abort state is re-read
  // after every `await` — TS would otherwise keep the first check's
  // `false` narrowing alive across the event-loop yield.
  const isCancelled = () => signal?.aborted === true;

  // Per-command aggregates over the whole filtered corpus — the same
  // hard filter modes as the entry scan, so scores never see excluded rows.
  const stats = store.queryCommandStats({
    context: query.context,
    modes: query.modes,
  });
  const scoreByCommand = new Map<string, number>();
  for (const stat of stats) {
    scoreByCommand.set(
      stat.command,
      scoreCommandStats(stat, {
        nowNs,
        ...(options.cwdBoost !== undefined
          ? { cwdBoost: options.cwdBoost }
          : {}),
        ...(options.frecencyMultipliers !== undefined
          ? { frecencyMultipliers: options.frecencyMultipliers }
          : {}),
      }).score,
    );
  }

  const rows: PickerRow[] = [];
  let sinceYield = 0;
  for (const entry of store.iterateEntries({
    context: query.context,
    modes: query.modes,
  })) {
    if (isCancelled()) {
      throw new PickerCorpusCancelled();
    }
    rows.push(
      buildPickerRow(entry, {
        host: query.context.host,
        score: scoreByCommand.get(entry.command) ?? 0,
      }),
    );
    sinceYield += 1;
    if (sinceYield >= chunkSize) {
      sinceYield = 0;
      await yieldToEventLoop();
      if (isCancelled()) {
        throw new PickerCorpusCancelled();
      }
    }
  }

  rows.sort(compareRows);
  const byId = new Map<string, PickerRow>();
  const ids: string[] = [];
  for (const row of rows) {
    byId.set(row.id, row);
    ids.push(row.id);
  }
  return { rows, byId, ids };
}

/**
 * Remove one row from a loaded corpus — the picker-side half of a committed
 * delete (#64). Reassigns `ids`/`rows`/`byId` rather than mutating in place
 * so callers holding the previous collections (e.g. a `Picker`'s item
 * list) are unaffected; the fzf searcher reads `corpus.ids`/`corpus.byId`
 * lazily per call and its stale index entries are filtered out by
 * `matchPickerRows`' item intersection either way. Returns false when the
 * id is not in the corpus.
 */
export function removePickerCorpusRow(
  corpus: PickerCorpus,
  id: string,
): boolean {
  if (!corpus.ids.includes(id)) return false;
  corpus.ids = corpus.ids.filter((rowId) => rowId !== id);
  corpus.rows = corpus.rows.filter((row) => row.id !== id);
  const byId = new Map(corpus.byId);
  byId.delete(id);
  corpus.byId = byId;
  return true;
}
