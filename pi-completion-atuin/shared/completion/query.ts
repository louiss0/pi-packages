/**
 * Pi-free assembly of the per-Pi-session Atuin history query context:
 * session id, command-origin host, effective filter mode, and frecency
 * multipliers — all resolved once per session from env/config/host facts.
 */

import {
  parseFilterMode,
  resolveDefaultFilterMode,
} from "../history/filter-mode";
import { uuidv7 } from "../history/session";
import type {
  AtuinFilterMode,
  FrecencyMultipliers,
  HistoryQueryContext,
} from "../history/types";
import type { AtuinSearchInspection } from "../state/types";

/** Upstream `cmd-origin` fallbacks when neither env nor OS probing yields a host. */
const UNKNOWN_HOST = "unknown-host";

export interface CompletionQueryInput {
  /** Effective environment (`ATUIN_SESSION`, `ATUIN_HOST_NAME`, …). */
  env: Record<string, string | undefined>;
  /** Pi session working directory. */
  cwd: string;
  /** `os.hostname()` result; `undefined` when the probe failed. */
  hostname: string | undefined;
  /** Nearest VCS root at or above `cwd` (`findVcsRoot`); `undefined` outside a repo. */
  vcsRoot: string | undefined;
  /** Effective search/filter settings from `inspectConfig`. */
  search: AtuinSearchInspection;
  /** Session id generator; defaults to `uuidv7`. Injectable for tests. */
  generateSessionId?: () => string;
}

export interface CompletionQueryResolution {
  /** Static per-session context passed to every `rankCommands` call. */
  context: HistoryQueryContext;
  /** Single effective filter mode — the `default_filter_mode` port. */
  modes: readonly AtuinFilterMode[];
  /** Effective frecency score multipliers from `[search]` settings. */
  frecencyMultipliers: FrecencyMultipliers;
  /**
   * Raw `filter_mode`/`search.filters` values dropped as unrecognized —
   * surfaced so the entrypoint can warn once per session.
   */
  ignoredFilterModes: string[];
}

function nonempty(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

/**
 * Resolve the session id the way upstream `Session` does: an inherited
 * `ATUIN_SESSION` wins verbatim; otherwise one stable UUIDv7 per Pi
 * session (generated once here, reused for every query).
 */
export function resolveCompletionSession(
  env: Record<string, string | undefined>,
  generate: () => string = uuidv7,
): string {
  const inherited = env["ATUIN_SESSION"];
  return nonempty(inherited) ? inherited : generate();
}

/**
 * Resolve the command-origin host like upstream `CmdOrigin`: `ATUIN_HOST_NAME`
 * wins, then the OS hostname probe, then `unknown-host`. The `:user` half is
 * not needed — history SQL compares only the host portion.
 */
export function resolveCompletionHost(
  env: Record<string, string | undefined>,
  hostname: string | undefined,
): string {
  const override = env["ATUIN_HOST_NAME"];
  if (nonempty(override)) {
    return override;
  }
  return nonempty(hostname) ? hostname : UNKNOWN_HOST;
}

/**
 * Assemble the static query inputs for inline completion. Filter modes are
 * validated leniently: unrecognized raw values are dropped into
 * `ignoredFilterModes` instead of failing (upstream would reject the whole
 * config; completion degrades to the remaining valid modes).
 */
export function resolveCompletionQuery(
  input: CompletionQueryInput,
): CompletionQueryResolution {
  const ignoredFilterModes: string[] = [];

  const rawFilterMode = input.search.filterMode;
  const parsedFilterMode =
    rawFilterMode === undefined ? undefined : parseFilterMode(rawFilterMode);
  if (rawFilterMode !== undefined && parsedFilterMode === undefined) {
    ignoredFilterModes.push(rawFilterMode);
  }

  const filters: AtuinFilterMode[] = [];
  for (const raw of input.search.filters) {
    const parsed = parseFilterMode(raw);
    if (parsed === undefined) {
      ignoredFilterModes.push(raw);
    } else {
      filters.push(parsed);
    }
  }

  const mode = resolveDefaultFilterMode({
    ...(parsedFilterMode !== undefined ? { filterMode: parsedFilterMode } : {}),
    filters,
    workspaces: input.search.workspaces,
    hasVcsRoot: input.vcsRoot !== undefined,
  });

  const context: HistoryQueryContext = {
    session: resolveCompletionSession(
      input.env,
      input.generateSessionId ?? uuidv7,
    ),
    cwd: input.cwd,
    host: resolveCompletionHost(input.env, input.hostname),
    ...(input.vcsRoot !== undefined ? { vcsRoot: input.vcsRoot } : {}),
  };

  return {
    context,
    modes: [mode],
    frecencyMultipliers: {
      recency: input.search.recencyScoreMultiplier,
      frequency: input.search.frequencyScoreMultiplier,
      frecency: input.search.frecencyScoreMultiplier,
    },
    ignoredFilterModes,
  };
}
