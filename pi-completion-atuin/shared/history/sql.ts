/**
 * Pi-free SQL compilation for Atuin 18.30.x history queries.
 *
 * Ports the WHERE-clause semantics of `crates/atuin-client/src/database.rs`
 * (`Sqlite::list` / `build_search_sql`) at tag `v18.30.0`:
 *
 * - `global`: no extra predicate.
 * - `host`: `origin_sql_filter` — the `hostname` column holds `host:user`,
 *   so the host matches exactly or as the `host:` prefix range
 *   (`host` <= value < `host;` catches every `host:*` spelling, including the
 *   legacy colonless and colon-terminated forms upstream documents).
 * - `session`: `session = ?`.
 * - `session-preload`: `session = ? OR timestamp < session_start`, where the
 *   start comes from the UUIDv1/v6/v7 session id; an unparseable session
 *   degrades to a plain session match (upstream `ShellSession::parse`).
 * - `directory`: `cwd = ?`.
 * - `workspace`: `(cwd = ? OR cwd LIKE ? ESCAPE '\')` over the VCS root (or
 *   cwd), with LIKE wildcards in the root escaped — `workspace_sql_filter`.
 *
 * Values are bound parameters rather than upstream's inlined `quote()`
 * literals; the predicates are identical. LIKE keeps SQLite's default
 * ASCII-case-insensitive matching, matching upstream (no
 * `case_sensitive_like` pragma is set there either).
 */

import { sep } from "node:path";

import { parseShellSessionStartNs } from "./session";
import type {
  AtuinFilterMode,
  HistoryEntriesQuery,
  HistoryQuery,
  HistoryQueryContext,
} from "./types";
import { workspaceRootFor } from "./vcs";

/** Values node:sqlite accepts as bound parameters. */
export type SqlValue = string | number | bigint | null | Uint8Array;

export interface CompiledQuery {
  /** `WHERE ...` clause, or "" when nothing restricts the scan. */
  whereSql: string;
  params: SqlValue[];
}

/**
 * `origin_sql_filter` upstream: match `hostname` (= `host:user`) against the
 * current command-origin host, case-insensitively, including legacy rows that
 * stored a bare host or `host:` with no user.
 */
export function originSqlFilter(host: string): {
  sql: string;
  params: SqlValue[];
} {
  const lowered = host.toLowerCase();
  return {
    sql: "(lower(hostname) = ? OR (lower(hostname) >= ? AND lower(hostname) < ?))",
    params: [lowered, `${lowered}:`, `${lowered};`],
  };
}

/**
 * `workspace_sql_filter` upstream: `cwd` equals the workspace root or sits
 * below it. The LIKE prefix gets a trailing separator so sibling directories
 * sharing a name prefix (`repo` vs `repo-server`) cannot match, and `%`, `_`,
 * `\` are escaped for the `ESCAPE '\'` clause.
 *
 * `separator` is the platform path separator used when recording cwds
 * (`path.sep` in production); tests may pass it explicitly.
 */
export function workspaceSqlFilter(
  root: string,
  separator: string = sep,
): { sql: string; params: SqlValue[] } {
  // `display_rich().trailing_slash(true)`: append the separator unless the
  // root already ends with it (upstream checks only MAIN_SEPARATOR).
  const prefix = root.endsWith(separator) ? root : `${root}${separator}`;

  // `Path::parent().is_none()`: filesystem roots keep their separator in the
  // exact arm; every other root is compared without it.
  const exact = isFilesystemRoot(root, separator)
    ? root
    : stripTrailingSep(prefix);

  // Escape order matters: backslashes first so later escapes aren't doubled.
  const escaped = prefix
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");

  return {
    sql: "(cwd = ? OR cwd LIKE ? ESCAPE '\\')",
    params: [exact, `${escaped}%`],
  };
}

function stripTrailingSep(path: string): string {
  return path.endsWith("/") || path.endsWith("\\") ? path.slice(0, -1) : path;
}

/**
 * Whether `root` is a filesystem root — the cases where Rust's
 * `Path::parent()` returns `None`: `/` (or `\`), a drive root like `C:\` or
 * `C:/`, and a UNC share root `\\host\share[\\]`.
 */
function isFilesystemRoot(root: string, separator: string): boolean {
  const trimmed = root.replace(/[\\/]+$/, "");
  if (trimmed === "") {
    // The root itself was all separators ("/", "\\", "//" ...).
    return (
      root.includes(separator) || root.includes("\\") || root.includes("/")
    );
  }
  // Drive root: "C:\" or "C:/" — a bare "C:" has a (empty) parent upstream.
  if (/^[a-zA-Z]:$/.test(trimmed) && /[\\/]/.test(root.slice(2))) {
    return true;
  }
  // UNC share root: "\\host\share" possibly with a trailing separator.
  if (/^\\\\[^\\/]+[\\/][^\\/]+$/.test(trimmed)) {
    return true;
  }
  return false;
}

/** The session-preload arm: `session = ?` OR before the session start. */
function sessionPreloadClause(context: HistoryQueryContext): {
  sql: string;
  params: SqlValue[];
} {
  const startNs = parseShellSessionStartNs(context.session);
  if (startNs === undefined) {
    return { sql: "(session = ?)", params: [context.session] };
  }
  return {
    sql: "(session = ? OR timestamp < ?)",
    params: [context.session, startNs],
  };
}

function modeClause(
  mode: AtuinFilterMode,
  context: HistoryQueryContext,
  separator: string,
): { sql: string; params: SqlValue[] } {
  switch (mode) {
    case "global":
      return { sql: "", params: [] };
    case "host":
      return originSqlFilter(context.host);
    case "session":
      return { sql: "(session = ?)", params: [context.session] };
    case "session-preload":
      return sessionPreloadClause(context);
    case "directory":
      return { sql: "(cwd = ?)", params: [context.cwd] };
    case "workspace":
      return workspaceSqlFilter(workspaceRootFor(context), separator);
  }
}

/** Upper bound for a case-sensitive prefix range, or `undefined` when the
 * prefix consists solely of U+10FFFF (no greater string shares it — a bare
 * `command >= ?` is then exact). */
export function prefixSuccessor(prefix: string): string | undefined {
  const chars = [...prefix];
  let i = chars.length - 1;
  while (i >= 0 && chars[i] === "\u{10ffff}") {
    i -= 1;
  }
  if (i < 0) {
    return undefined;
  }
  const next = String.fromCodePoint(chars[i]!.codePointAt(0)! + 1);
  return chars.slice(0, i).join("") + next;
}

/**
 * Compile a `HistoryQuery` into a `WHERE` clause + bound params. Modes are
 * ANDed in the order given (upstream `Sqlite::list` semantics); `global`
 * contributes nothing. Every clause is parenthesized so `OR` arms inside
 * `session-preload`/`host`/`workspace` can never leak across ANDs.
 */
export function compileHistoryQuery(
  query: HistoryQuery,
  options?: { separator?: string },
): CompiledQuery {
  const separator = options?.separator ?? sep;
  const clauses: string[] = [];
  const params: SqlValue[] = [];

  for (const mode of query.modes) {
    const fragment = modeClause(mode, query.context, separator);
    if (fragment.sql !== "") {
      clauses.push(fragment.sql);
      params.push(...fragment.params);
    }
  }

  const prefix = query.prefix;
  if (prefix !== undefined && prefix !== "") {
    const successor = prefixSuccessor(prefix);
    if (successor === undefined) {
      clauses.push("(command >= ?)");
      params.push(prefix);
    } else {
      clauses.push("(command >= ? AND command < ?)");
      params.push(prefix, successor);
    }
  }

  if (query.exit !== undefined && query.exit.length > 0) {
    clauses.push(`(exit IN (${query.exit.map(() => "?").join(", ")}))`);
    params.push(...query.exit);
  }
  if (query.excludeExit !== undefined && query.excludeExit.length > 0) {
    clauses.push(
      `(exit NOT IN (${query.excludeExit.map(() => "?").join(", ")}))`,
    );
    params.push(...query.excludeExit);
  }
  if (query.onlyFailed === true) {
    clauses.push("(exit != 0 AND exit != -1)");
  }
  if (query.includeDeleted !== true) {
    clauses.push("(deleted_at IS NULL)");
  }

  return {
    whereSql: clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`,
    params,
  };
}

const HISTORY_COLUMNS =
  "id, timestamp, duration, exit, command, cwd, session, hostname, " +
  "deleted_at, author, intent, shell, author_kind";

/** Newest-first ordering shared by entry scans and representative lookups. */
export const HISTORY_ORDER_SQL = "ORDER BY timestamp DESC, rowid DESC";

export function historyColumnsSql(): string {
  return HISTORY_COLUMNS;
}

export function historyEntriesSql(
  query: HistoryEntriesQuery,
  options?: { separator?: string },
): { sql: string; params: SqlValue[] } {
  const compiled = compileHistoryQuery(query, options);
  const tail = limitOffsetTail(query.limit, query.offset);
  return {
    sql: `SELECT ${HISTORY_COLUMNS} FROM history ${compiled.whereSql} ${HISTORY_ORDER_SQL}${tail.sql}`,
    params: [...compiled.params, ...tail.params],
  };
}

/** Upstream `build_search_sql` tail: `LIMIT`/`OFFSET` with SQLite's
 * `LIMIT -1 OFFSET n` requirement when only an offset is given. */
function limitOffsetTail(
  limit: number | undefined,
  offset: number | undefined,
): { sql: string; params: SqlValue[] } {
  if (limit !== undefined && offset !== undefined) {
    return { sql: " LIMIT ? OFFSET ?", params: [limit, offset] };
  }
  if (limit !== undefined) {
    return { sql: " LIMIT ?", params: [limit] };
  }
  if (offset !== undefined) {
    return { sql: " LIMIT -1 OFFSET ?", params: [offset] };
  }
  return { sql: "", params: [] };
}
