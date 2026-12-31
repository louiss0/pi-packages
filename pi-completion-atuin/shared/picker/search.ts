/**
 * Pi-free picker search — the ONLY module allowed to touch the npm `fzf`
 * package (`fzf-for-js` upstream). It wraps `AsyncFzf` so that:
 *
 * - evaluation is chunked (fzf processes ~1000 rows per event-loop tick)
 *   and cancellable: every `find` supersedes and cancels the previous
 *   in-flight search;
 * - fzf's documented extended query syntax is preserved via
 *   `asyncExtendedMatch` (`'exact`, `^prefix`, `suffix$`, `!inverse`,
 *   `|` or-groups, `\ ` escaped space) with `smart-case` casing;
 * - ranking is "fzf-style fuzzy score dominates": fzf sorts by score and
 *   our tiebreaker applies recency (newest execution first) then id;
 * - the corpus is never capped — `limit` stays `Infinity`.
 *
 * No `fzf` type appears in this module's public surface: callers see only
 * `PickerSearcher`/`PickerCorpus` shapes.
 */

import { AsyncFzf, asyncExtendedMatch } from "fzf";
import type { FzfResultItem, Tiebreaker } from "fzf";

import type { PickerCorpus } from "./corpus";

/**
 * Session-scoped fuzzy searcher over a loaded picker corpus. `find` resolves
 * to picker item ids (row ids) in display order; an empty query returns the
 * corpus's initial (cwd-boosted frecency) order.
 */
export interface PickerSearcher {
  find(query: string): Promise<string[]>;
}

/**
 * Create the searcher for a corpus. The `AsyncFzf` instance is built once
 * and reused for every keystroke — its rune index is the expensive part —
 * which is what makes session-level caching effective.
 */
export function createPickerSearcher(corpus: PickerCorpus): PickerSearcher {
  // Tiebreak applied only when two rows share an identical fuzzy score:
  // newest execution first, then id for a deterministic total order.
  const byRecencyThenId: Tiebreaker<string> = (
    a: FzfResultItem<string>,
    b: FzfResultItem<string>,
  ) => {
    const rowA = corpus.byId.get(a.item);
    const rowB = corpus.byId.get(b.item);
    if (
      rowA !== undefined &&
      rowB !== undefined &&
      rowA.timestampNs !== rowB.timestampNs
    ) {
      return rowA.timestampNs > rowB.timestampNs ? -1 : 1;
    }
    return a.item < b.item ? -1 : a.item > b.item ? 1 : 0;
  };

  const finder = new AsyncFzf([...corpus.ids], {
    // Search the flattened command text — the same string rows display.
    selector: (id: string) => corpus.byId.get(id)?.flattened ?? "",
    match: asyncExtendedMatch,
    casing: "smart-case",
    fuzzy: "v2",
    normalize: true,
    forward: true,
    sort: true,
    limit: Number.POSITIVE_INFINITY,
    tiebreakers: [byRecencyThenId],
  });

  return {
    find: async (query: string): Promise<string[]> => {
      if (query === "") {
        return [...corpus.ids];
      }
      const results = await finder.find(query);
      return results.map((result) => result.item);
    },
  };
}
