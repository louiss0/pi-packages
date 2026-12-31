/**
 * Pi-free types for read-only Atuin `history.db` queries.
 *
 * The query surface mirrors Atuin 18.30.x `crates/atuin-client/src/database.rs`:
 * the six `FilterMode`s are hard SQL filters, `session-preload` derives its
 * cutoff from the UUIDv1/v6/v7 session id, and ranking is the daemon index's
 * recency/frequency frecency plus a spec-mandated current-directory boost.
 * Nothing here writes; every query runs against a read-only connection.
 */

import type { AtuinSchemaMismatch, AtuinStoreState } from "../state/types";

/**
 * The pinned Atuin 18.30.x history filter modes, spelled as upstream's
 * `FilterMode` serde names (`settings.rs`): `global`, `host`, `session`,
 * `directory`, `workspace`, `session-preload`.
 */
export type AtuinFilterMode =
  | "global"
  | "host"
  | "session"
  | "directory"
  | "workspace"
  | "session-preload";

export const ATUIN_FILTER_MODES: readonly AtuinFilterMode[] = [
  "global",
  "host",
  "session",
  "directory",
  "workspace",
  "session-preload",
];

/**
 * The query-time context upstream calls `Context` (`database.rs`): the
 * session, cwd, command-origin host, and optional VCS root that the filter
 * modes compare against. `host` is the host half of the `host:user` command
 * origin (`ATUIN_HOST_NAME`/`whoami::hostname()` upstream); the SQL lowercases
 * it, so casing does not matter.
 */
export interface HistoryQueryContext {
  /** Current session id (`ATUIN_SESSION` or the generated per-Pi-session UUIDv7). */
  session: string;
  /** Current working directory. */
  cwd: string;
  /** Command-origin host, without the `:user` half. */
  host: string;
  /**
   * Nearest VCS root at or above `cwd` (`utils::in_vcs_repo` upstream).
   * `workspace` mode scopes to this root, falling back to `cwd` when unset.
   */
  vcsRoot?: string;
}

/** Whether a human or an agent wrote the entry (`author_kind` 1/2). */
export type HistoryAuthorKind = "user" | "agent";

/**
 * One decoded `history` row — the picker-relevant metadata plus the full
 * upstream column set. Timestamps are Unix-epoch nanoseconds as `bigint`
 * (the column is an i64 that overflows f64); `exit` stays a `number` because
 * exit codes and the `-1` unknown sentinel fit comfortably.
 */
export interface HistoryEntry {
  /** Client-generated UUID (simple, hyphen-less form as stored). */
  id: string;
  /** When the command ran, Unix nanoseconds. */
  timestampNs: bigint;
  /** Run duration in nanoseconds; `-1` while running or unknown. */
  durationNs: bigint;
  /** Exit code; `-1` is the unknown/running sentinel. */
  exit: number;
  command: string;
  cwd: string;
  session: string;
  /** The `host:user` command origin, stored in the `hostname` column. */
  hostname: string;
  /**
   * Resolved author: the stored `author` column, or — when NULL/blank — the
   * user half of `hostname` (upstream `History::from_row` defaulting).
   */
  author: string;
  /** Optional rationale; absent when NULL/blank. */
  intent?: string;
  /** Recording shell; absent when NULL. */
  shell?: string;
  /** Declared author kind; absent when NULL or an unrecognised value. */
  authorKind?: HistoryAuthorKind;
  /** Soft-delete timestamp, Unix nanoseconds; only set with `includeDeleted`. */
  deletedAtNs?: bigint;
}

/**
 * Query options shared by the entry scan and the ranked-command query.
 * `modes` are applied in order and ANDed, exactly like upstream
 * `Sqlite::list(filters, ..)`; pass a single mode for search-style queries.
 */
export interface HistoryQuery {
  context: HistoryQueryContext;
  modes: readonly AtuinFilterMode[];
  /**
   * Case-sensitive command prefix (the inline-completion match). Translates
   * to a `command >= ? AND command < ?` range so it stays index-friendly and
   * binary-exact — deliberately NOT `LIKE`, which is ASCII-case-insensitive.
   */
  prefix?: string;
  /** Include soft-deleted rows. Default false (`deleted_at IS NULL`). */
  includeDeleted?: boolean;
  /** `OptFilters.exit` upstream: only these exit codes. */
  exit?: readonly number[];
  /** `OptFilters.exclude_exit` upstream: all but these exit codes. */
  excludeExit?: readonly number[];
  /** `OptFilters.only_failed` upstream: `exit != 0 AND exit != -1`. */
  onlyFailed?: boolean;
}

/** Options for the per-execution entry scan (picker corpus). */
export interface HistoryEntriesQuery extends HistoryQuery {
  limit?: number;
  offset?: number;
}

/** Per-command aggregate over the filtered corpus (no silent cap). */
export interface CommandRunStats {
  command: string;
  /** Number of matching live executions of this exact command text. */
  runs: number;
  /** Newest matching execution timestamp, Unix nanoseconds. */
  lastTimestampNs: bigint;
  /** How many of those runs happened in `context.cwd`. */
  cwdRuns: number;
}

/**
 * One deduplicated command for inline ranking: stats over the whole filtered
 * corpus, the newest representative row, and the cwd-boosted frecency score.
 */
export interface RankedCommand {
  command: string;
  /** Newest matching row for this command inside the filtered corpus. */
  representative: HistoryEntry;
  runs: number;
  lastTimestampNs: bigint;
  cwdRuns: number;
  /** Cwd-boosted frecency; higher ranks first. */
  score: number;
}

/** Upstream `Search` frecency multipliers (`recency_score_multiplier` etc.). */
export interface FrecencyMultipliers {
  recency: number;
  frequency: number;
  frecency: number;
}

export interface RankCommandsQuery extends HistoryQuery {
  /** Cap on returned commands; the corpus scan itself is never capped. */
  limit?: number;
  /** Evaluation instant for recency decay; defaults to the wall clock. */
  nowNs?: bigint;
  /**
   * Score multiplier applied to commands with at least one run in
   * `context.cwd`. Ranking-only: applied after hard filters, default 2.
   */
  cwdBoost?: number;
  /** Upstream `search.*_score_multiplier` settings; default all 1.0. */
  frecencyMultipliers?: FrecencyMultipliers;
  /**
   * Drop commands whose every recorded run exited non-zero — a run counts
   * as failed only with a definitive exit code (`exit != 0 AND exit != -1`,
   * the unknown/running sentinel is not a failure). Aggregate-level
   * (`GROUP BY`/`HAVING`), applied before scoring and `limit`.
   */
  excludeAllFailed?: boolean;
}

/** Why `history.db` could not be opened for queries. */
export interface HistoryStoreUnavailable {
  state: AtuinStoreState;
  mismatch?: AtuinSchemaMismatch;
  detail: string;
  appliedMigrations?: number;
  schemaVersion?: number;
}

export type HistoryStoreOpenResult =
  | { ok: true; store: AtuinHistoryStore }
  | { ok: false; unavailable: HistoryStoreUnavailable };

/**
 * The open read-only history store. Instances are not safe for concurrent
 * use across threads (there are none in-process) but queries are synchronous
 * and cheap to issue per keystroke.
 */
export interface AtuinHistoryStore {
  /** Filesystem path of the underlying `history.db`. */
  readonly path: string;
  /** Live (non-deleted) row count — cheap partial-index count upstream-style. */
  countEntries(query?: Pick<HistoryQuery, "modes" | "context">): number;
  /**
   * Every matching execution, newest first (`timestamp DESC, rowid DESC`),
   * decoded to `HistoryEntry`. No implicit cap — callers chunk or limit.
   */
  queryEntries(query: HistoryEntriesQuery): HistoryEntry[];
  /**
   * Streaming variant of `queryEntries` for the large-corpus picker scan:
   * rows are decoded lazily as the iterable is consumed.
   */
  iterateEntries(query: HistoryEntriesQuery): Iterable<HistoryEntry>;
  /**
   * Per-command aggregates (`runs`, `lastTimestampNs`, `cwdRuns`) over the
   * entire filtered corpus — never capped, never silently truncated.
   * `options.excludeAllFailed` drops commands whose every run exited
   * non-zero (aggregate-level, like `RankCommandsQuery.excludeAllFailed`).
   */
  queryCommandStats(
    query: HistoryQuery,
    options?: { excludeAllFailed?: boolean },
  ): CommandRunStats[];
  /**
   * Inline-ranking query: deduplicates exact command text keeping the newest
   * representative, scores each command with cwd-boosted frecency, and
   * returns the top `limit` (all of them when unset).
   */
  rankCommands(query: RankCommandsQuery): RankedCommand[];
  close(): void;
}
