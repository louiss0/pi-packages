/**
 * Pi-free session-scoped picker service (issue #63).
 *
 * Resolves the effective Atuin config and opens `history.db` read-only
 * through the same pinned-schema path the inline completion uses, then
 * lazily builds the picker corpus ONCE per session: the full-corpus scan
 * (`shared/picker/corpus.ts`) plus the fzf searcher
 * (`shared/picker/search.ts`) are cached so repeated `alt+h` presses never
 * rescan SQLite or rebuild the rune index.
 *
 * Degradation mirrors `createCompletionService`: the `cli` backend, a
 * non-file `db_path`, or a failed pinned-schema open yield an `unavailable`
 * service whose `open` resolves to `null`.
 */

import type { AtuinBackend } from "../settings";
import { resolveHistoryServiceContext } from "../completion/service";
import type { CompletionServiceDeps } from "../completion/service";
import { nowNs as wallClockNowNs } from "../time";
import {
  buildPickerCorpus,
  PickerCorpusCancelled,
  type PickerCorpus,
} from "./corpus";
import { createPickerSearcher, type PickerSearcher } from "./search";

/** A loaded, session-cached picker backend. */
export interface PickerSession {
  /** All execution rows in initial (cwd-boosted frecency) order. */
  readonly corpus: PickerCorpus;
  /** Cancellable chunked fzf search over the corpus. */
  readonly searcher: PickerSearcher;
  /** Home directory for `~` cwd display; `undefined` when unresolvable. */
  readonly homeDir: string | undefined;
  /** Evaluation instant used for corpus scoring and row labels. */
  readonly nowNs: bigint;
}

export interface PickerServiceOpenOptions {
  /** Cancels an in-progress corpus scan (e.g. the picker was dismissed). */
  signal?: AbortSignal;
}

export type PickerServiceStatus = "ready" | "unavailable";

export interface PickerService {
  readonly status: PickerServiceStatus;
  /** Why the service is unavailable; `undefined` when `status` is ready. */
  readonly detail?: string;
  /**
   * Raw `filter_mode`/`search.filters` values dropped as unrecognized —
   * the entrypoint warns once per session when non-empty.
   */
  readonly ignoredFilterModes: readonly string[];
  /**
   * Load the corpus + searcher, caching the result for the session. Later
   * calls return the same session. Resolves to `null` when unavailable or
   * when the scan was cancelled; a cancelled/failed scan is NOT cached, so
   * the next call retries.
   */
  open(options?: PickerServiceOpenOptions): Promise<PickerSession | null>;
  /** Release the underlying store; safe to call on unavailable services. */
  close(): void;
}

export interface CreatePickerServiceInput {
  /** Extension `backend` setting (`auto` | `direct` | `cli`). */
  backend: AtuinBackend;
  deps: CompletionServiceDeps;
}

function unavailable(detail: string): PickerService {
  return {
    status: "unavailable",
    detail,
    ignoredFilterModes: [],
    open: async () => null,
    close: () => undefined,
  };
}

/**
 * Resolve config, open the history store, and assemble the static query
 * context — identical inputs to `createCompletionService`, so the picker
 * and inline completion always agree on filter modes and frecency.
 */
export function createPickerService(
  input: CreatePickerServiceInput,
): PickerService {
  const { deps } = input;
  const context = resolveHistoryServiceContext(
    input.backend,
    deps,
    "the history picker",
  );
  if (!context.ok) {
    return unavailable(context.detail);
  }
  const { store, resolution } = context;

  const baseQuery = {
    context: resolution.context,
    modes: resolution.modes,
  };

  // Session-level cache: the in-flight (or resolved) load is shared by all
  // `open` callers; failures clear it so the next press retries.
  let pending: Promise<PickerSession | null> | undefined;

  const load = (
    options?: PickerServiceOpenOptions,
  ): Promise<PickerSession | null> => {
    pending ??= (async () => {
      const nowNs = wallClockNowNs();
      try {
        const corpus = await buildPickerCorpus(store, baseQuery, {
          nowNs,
          frecencyMultipliers: resolution.frecencyMultipliers,
          ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        });
        return {
          corpus,
          searcher: createPickerSearcher(corpus),
          homeDir: deps.homeDir,
          nowNs,
        } satisfies PickerSession;
      } catch (error) {
        pending = undefined;
        if (error instanceof PickerCorpusCancelled) {
          return null;
        }
        throw error;
      }
    })();
    return pending;
  };

  return {
    status: "ready",
    ignoredFilterModes: resolution.ignoredFilterModes,
    open: load,
    close: () => {
      pending = undefined;
      store.close();
    },
  };
}
