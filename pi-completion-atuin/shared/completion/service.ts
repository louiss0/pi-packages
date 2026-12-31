/**
 * Pi-free per-session inline-completion service: resolves the effective
 * Atuin config (`shared/state`), opens `history.db` read-only through the
 * pinned-schema store (`shared/history`), and assembles the static
 * query context (session id, command-origin host, filter mode, frecency
 * multipliers) once per Pi session.
 *
 * Every host interaction is injected so tests never touch the real
 * filesystem, environment, or SQLite; `createNodeCompletionDeps()` wires
 * the production `node:fs`/`node:os` implementations.
 *
 * Degradation is explicit, never fatal: a missing/incompatible store, a
 * non-file `db_path`, or the `cli` backend yields an `unavailable` service
 * whose `suggest` returns no commands — the provider then falls back to the
 * built-in completion behavior.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";

import { findVcsRoot } from "../history/vcs";
import {
  canonicalizePath,
  isFile,
  probeHostname,
  readTextFile,
} from "../node-host";
import { openAtuinHistoryStore } from "../history/store";
import type {
  AtuinHistoryStore,
  HistoryStoreOpenResult,
  RankedCommand,
} from "../history/types";
import type { AtuinBackend } from "../settings";
import { inspectConfig } from "../state/config";
import { resolveAtuinConfigLocation } from "../state/inspect";
import { resolveCompletionQuery } from "./query";
import type { CompletionQueryResolution } from "./query";

/** Host facts and probes the service needs; all injected for tests. */
export interface CompletionServiceDeps {
  /** Effective environment (`ATUIN_*` and path vars). */
  env: Record<string, string | undefined>;
  /** User home directory; `undefined` when unresolvable. */
  homeDir: string | undefined;
  /** Pi session working directory. */
  cwd: string;
  /** `os.hostname()` result; `undefined` when the probe failed. */
  hostname: string | undefined;
  /** `fs.existsSync`-equivalent. */
  exists: (path: string) => boolean;
  /** `fs.statSync().isFile()`-equivalent, following symlinks. */
  isFile: (path: string) => boolean;
  /** Read a file as UTF-8; `undefined` when missing or unreadable. */
  readText: (path: string) => string | undefined;
  /** Canonicalize (realpath) a path; `undefined` when it cannot resolve. */
  canonicalize: (path: string) => string | undefined;
  /**
   * Open `history.db` read-only after pinned-schema verification.
   * Defaults to `openAtuinHistoryStore` (accepts `HistoryStoreDeps`-style
   * overrides through the second parameter of that function only in
   * tests — production callers use the real opener).
   */
  openStore?: (path: string) => HistoryStoreOpenResult;
}

/** Per-call ranking options forwarded to `AtuinHistoryStore.rankCommands`. */
export interface CompletionSuggestOptions {
  /** Cap on returned commands (the `maxInlineSuggestions` setting). */
  limit?: number;
  /** Drop commands whose every run exited non-zero. */
  excludeAllFailed?: boolean;
  /** Evaluation instant for recency decay; defaults to the wall clock. */
  nowNs?: bigint;
}

export type CompletionServiceStatus = "ready" | "unavailable";

/**
 * The session-scoped completion backend. `suggest` is synchronous (the
 * store API is synchronous) and cheap enough to run per keystroke.
 */
export interface CompletionService {
  readonly status: CompletionServiceStatus;
  /** Why the service is unavailable; `undefined` when `status` is ready. */
  readonly detail?: string;
  /**
   * Raw `filter_mode`/`search.filters` values dropped as unrecognized —
   * the entrypoint warns once per session when non-empty.
   */
  readonly ignoredFilterModes: readonly string[];
  /** Ranked history commands for `typedCommand` (already prefix-filtered). */
  suggest(
    typedCommand: string,
    options?: CompletionSuggestOptions,
  ): RankedCommand[];
  /** Release the underlying store; safe to call on unavailable services. */
  close(): void;
}

export interface CreateCompletionServiceInput {
  /** Extension `backend` setting (`auto` | `direct` | `cli`). */
  backend: AtuinBackend;
  deps: CompletionServiceDeps;
}

function unavailable(detail: string): CompletionService {
  return {
    status: "unavailable",
    detail,
    ignoredFilterModes: [],
    suggest: () => [],
    close: () => undefined,
  };
}

function safeFindVcsRoot(deps: CompletionServiceDeps): string | undefined {
  try {
    return findVcsRoot(deps.cwd, {
      exists: deps.exists,
      isFile: deps.isFile,
      readText: deps.readText,
      canonicalize: deps.canonicalize,
    });
  } catch {
    return undefined;
  }
}

/**
 * Result of the shared config/store/query preamble used by both the inline
 * completion service and the history picker service.
 */
export type HistoryServiceContext =
  | {
      ok: true;
      /** Open read-only `history.db` handle; caller owns `close()`. */
      store: AtuinHistoryStore;
      /** Static per-session query resolution (context, modes, frecency). */
      resolution: CompletionQueryResolution;
    }
  | { ok: false; detail: string };

/**
 * Resolve the effective Atuin config, open `history.db` read-only through
 * the pinned-schema store, and assemble the static query context — the
 * identical preamble `createCompletionService` and `createPickerService`
 * share so both surfaces always agree on filter modes and frecency.
 *
 * The `cli` backend never reads `history.db` directly — the CLI owns its
 * own data-dir semantics and per-keystroke shell-outs are not viable, so
 * `featureDescription` (e.g. `"inline completion"`, `"the history picker"`)
 * is interpolated into the unavailable detail. Non-file `db_path` and
 * failed pinned-schema opens also resolve `ok: false`.
 */
export function resolveHistoryServiceContext(
  backend: AtuinBackend,
  deps: CompletionServiceDeps,
  featureDescription: string,
): HistoryServiceContext {
  if (backend === "cli") {
    return {
      ok: false,
      detail: `backend 'cli' does not support ${featureDescription} (no direct history.db reads)`,
    };
  }

  const pathCtx = {
    env: deps.env,
    homeDir: deps.homeDir,
    cwd: deps.cwd,
    exists: deps.exists,
  };
  const location = resolveAtuinConfigLocation(deps);
  const config = inspectConfig({
    configFile: location.configFile,
    configDir: location.configDir,
    unconfiguredDataDir: location.unconfiguredDataDir,
    ctx: pathCtx,
    readText: deps.readText,
  });

  if (config.dbPath.kind !== "file") {
    return {
      ok: false,
      detail: `db_path resolves to ${config.dbPath.kind}, not a file history.db`,
    };
  }

  const openStore = deps.openStore ?? openAtuinHistoryStore;
  const opened = openStore(config.dbPath.path);
  if (!opened.ok) {
    return {
      ok: false,
      detail: `history store unavailable (${opened.unavailable.state}): ${opened.unavailable.detail}`,
    };
  }

  const resolution = resolveCompletionQuery({
    env: deps.env,
    cwd: deps.cwd,
    hostname: deps.hostname,
    vcsRoot: safeFindVcsRoot(deps),
    search: config.search,
  });

  return { ok: true, store: opened.store, resolution };
}

/**
 * Resolve config, open the history store, and assemble the static query
 * context. The `cli` backend never reads `history.db` directly — the CLI
 * owns its own data-dir semantics and per-keystroke shell-outs are not a
 * viable completion path, so the service reports `unavailable` instead.
 */
export function createCompletionService(
  input: CreateCompletionServiceInput,
): CompletionService {
  const context = resolveHistoryServiceContext(
    input.backend,
    input.deps,
    "inline completion",
  );
  if (!context.ok) {
    return unavailable(context.detail);
  }
  const { store, resolution } = context;

  const baseQuery = {
    context: resolution.context,
    modes: resolution.modes,
    frecencyMultipliers: resolution.frecencyMultipliers,
  };

  return {
    status: "ready",
    ignoredFilterModes: resolution.ignoredFilterModes,
    suggest: (typedCommand, options = {}) =>
      store.rankCommands({
        ...baseQuery,
        prefix: typedCommand,
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        ...(options.excludeAllFailed === true
          ? { excludeAllFailed: true }
          : {}),
        ...(options.nowNs !== undefined ? { nowNs: options.nowNs } : {}),
      }),
    close: () => {
      store.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Production deps
// ---------------------------------------------------------------------------

/**
 * Wire the real host implementations. `cwd`/`env`/`homeDir` default to the
 * process values; tests inject fakes through `CompletionServiceDeps`
 * directly instead of using this factory.
 */
export function createNodeCompletionDeps(
  overrides: Partial<CompletionServiceDeps> = {},
): CompletionServiceDeps {
  return {
    env: process.env,
    homeDir: homedir(),
    cwd: process.cwd(),
    hostname: probeHostname(),
    exists: existsSync,
    isFile,
    readText: readTextFile,
    canonicalize: canonicalizePath,
    ...overrides,
  };
}
