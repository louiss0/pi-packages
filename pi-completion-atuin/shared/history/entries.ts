/**
 * Pi-free decoding of `history` rows into `HistoryEntry`, ported from
 * Atuin 18.30.x `crates/atuin-client/src/database.rs`
 * (`impl FromRow for History`) and `history.rs` (`History::is_agent`,
 * `KNOWN_AGENTS`).
 *
 * The column list is the pinned `HISTORY_COLUMNS`; decoding reproduces
 * upstream's NULL/blank handling exactly so picker markers (agent-authored,
 * non-zero exit, foreign host) agree with what `atuin search` would show.
 */

import type { HistoryAuthorKind, HistoryEntry } from "./types";

/**
 * Agent author names upstream recognises when `author_kind` is unset
 * (`history.rs` `KNOWN_AGENTS`), pinned verbatim.
 */
export const KNOWN_AGENTS: readonly string[] = [
  "amp",
  "antigravity",
  "claude-code",
  "codex",
  "copilot",
  "grok",
  "hermes",
  "kimi",
  "kiro",
  "omp",
  "opencode",
  "pi",
  "vibe",
];

/** `UNKNOWN_USER` upstream (`atuin-domain/src/record/cmd_origin.rs`). */
const UNKNOWN_USER = "unknown-user";

type SqliteValue = unknown;

function asBigInt(value: SqliteValue): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return BigInt(Math.trunc(value));
  }
  if (typeof value === "string" && value !== "") {
    return BigInt(value);
  }
  throw new TypeError(`expected integer column, got ${String(value)}`);
}

function asNumber(value: SqliteValue): number {
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "number") {
    return value;
  }
  throw new TypeError(`expected numeric column, got ${String(value)}`);
}

function asString(value: SqliteValue): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }
  throw new TypeError(`expected text column, got ${String(value)}`);
}

function asNullableBigInt(value: SqliteValue): bigint | undefined {
  return value === null || value === undefined ? undefined : asBigInt(value);
}

function asNullableString(value: SqliteValue): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const text = asString(value);
  return text.trim() === "" ? undefined : text;
}

/**
 * The username half of a `host:user` origin — `CmdOrigin::parse_lenient`
 * upstream: everything after the FIRST `:`; a colonless value is a bare host
 * whose user is the `unknown-user` placeholder.
 */
export function cmdOriginParts(hostname: string): {
  host: string;
  user: string;
} {
  const sep = hostname.indexOf(":");
  if (sep === -1) {
    return { host: hostname, user: UNKNOWN_USER };
  }
  return { host: hostname.slice(0, sep), user: hostname.slice(sep + 1) };
}

function authorKindFromValue(
  value: SqliteValue,
): HistoryAuthorKind | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const kind = asNumber(value);
  // `AuthorKind::from_repr`: 1 = user, 2 = agent; anything else decodes as
  // "not stated", including values a newer Atuin wrote.
  if (kind === 1) {
    return "user";
  }
  if (kind === 2) {
    return "agent";
  }
  return undefined;
}

/**
 * Decode one `history` row (`HISTORY_COLUMNS` order is irrelevant — lookup is
 * by name). Mirrors `impl FromRow for History`:
 *
 * - `author` NULL/blank → user half of `hostname` (whole `hostname` when it
 *   has no `:`).
 * - `intent` NULL/blank → absent; `shell` NULL → absent (upstream does not
 *   blank-filter `shell`).
 * - `author_kind` outside {1, 2} → absent.
 */
export function decodeHistoryRow(row: Record<string, unknown>): HistoryEntry {
  const hostname = asString(row["hostname"]);
  const author =
    asNullableString(row["author"]) ?? deriveAuthorFromHostname(hostname);

  const entry: HistoryEntry = {
    id: asString(row["id"]),
    timestampNs: asBigInt(row["timestamp"]),
    durationNs: asBigInt(row["duration"]),
    exit: asNumber(row["exit"]),
    command: asString(row["command"]),
    cwd: asString(row["cwd"]),
    session: asString(row["session"]),
    hostname,
    author,
  };

  const intent = asNullableString(row["intent"]);
  if (intent !== undefined) {
    entry.intent = intent;
  }
  if (row["shell"] !== null && row["shell"] !== undefined) {
    entry.shell = asString(row["shell"]);
  }
  const authorKind = authorKindFromValue(row["author_kind"]);
  if (authorKind !== undefined) {
    entry.authorKind = authorKind;
  }
  const deletedAt = asNullableBigInt(row["deleted_at"]);
  if (deletedAt !== undefined) {
    entry.deletedAtNs = deletedAt;
  }
  return entry;
}

/** Upstream `from_row` author fallback: `CmdOrigin::try_from(hostname)` —
 * user half after the first `:`, or the whole hostname when colonless. */
function deriveAuthorFromHostname(hostname: string): string {
  const sep = hostname.indexOf(":");
  return sep === -1 ? hostname : hostname.slice(sep + 1);
}

/**
 * Upstream `History::is_agent`: `author_kind` is authoritative; without it,
 * a known agent name marks an agent UNLESS the author is only the username
 * the origin defaulted to (which is what stops a human user named `pi`
 * looking like the `pi` agent). When the origin user is the `unknown-user`
 * placeholder, upstream compares against the host instead — old writers
 * defaulted the author to the whole hostname for colonless origins.
 */
export function isAgentAuthored(entry: HistoryEntry): boolean {
  if (entry.authorKind !== undefined) {
    return entry.authorKind === "agent";
  }
  const { host, user } = cmdOriginParts(entry.hostname);
  const defaulted = user === UNKNOWN_USER ? host : user;
  return KNOWN_AGENTS.includes(entry.author) && entry.author !== defaulted;
}

/**
 * Picker display text for a command — same flattening as
 * `pi-completion-carapace`'s `flattenHistoryCommand`: trim, then join
 * newline-separated segments with the `⏎` glyph. Executable text stays
 * verbatim on `entry.command`; this is display-only.
 */
export function flattenCommandText(command: string): string {
  return command.trim().replace(/[ \t]*\r?\n[ \t]*/g, " ⏎ ");
}
