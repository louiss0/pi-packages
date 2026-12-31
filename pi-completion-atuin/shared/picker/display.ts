/**
 * Pi-free display/match helpers for the history picker (issue #63).
 *
 * These adapt `PickerRow`/`PickerSearcher` to the structural shapes
 * `pi-form-components`' `Picker` expects — WITHOUT importing that package,
 * so `shared/` stays free of Pi/TUI dependencies. The extension maps the
 * returned `{label, description}`/`string[]` values onto `PickerOptions`.
 */

import { formatPickerRowDescription, type PickerRow } from "./rows";
import type { PickerSearcher } from "./search";

/**
 * Structural equivalent of `PickerItemDisplay` from pi-form-components —
 * declared locally so this module never imports the TUI-facing package.
 */
export interface PickerRowDisplay {
  label: string;
  description: string;
}

/** Row → picker display: flattened command as label, metadata as description. */
export function describePickerRow(
  row: PickerRow,
  nowNs: bigint,
  homeDir?: string,
): PickerRowDisplay {
  return {
    label: row.flattened,
    description: formatPickerRowDescription(row, nowNs, homeDir),
  };
}

/**
 * `PickerOptions.matchItems` implementation: run the fzf search and keep
 * only ids present in the picker's item list, preserving the searcher's
 * rank order. The picker's own staleness/cancellation handling wraps the
 * returned promise.
 */
export async function matchPickerRows(
  searcher: PickerSearcher,
  items: ReadonlyArray<string>,
  query: string,
): Promise<string[]> {
  const ranked = await searcher.find(query);
  const allowed = new Set(items);
  return ranked.filter((id) => allowed.has(id));
}
