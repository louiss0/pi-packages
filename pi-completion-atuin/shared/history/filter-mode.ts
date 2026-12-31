/**
 * Pi-free port of Atuin 18.30.x `Settings::default_filter_mode`
 * (`atuin-settings.rs`): pick the configured `filter_mode` when it is a
 * member of `search.filters`, otherwise the first eligible filter in
 * `search.filters`, otherwise `global`.
 *
 * `workspace` is only eligible when the process is inside a VCS repo
 * (`in_vcs_repo`) and `workspaces` is enabled — matching upstream's
 * `matches!(filter_mode, FilterMode::Workspace) && !self.workspaces` guard.
 * Upstream parses `filter_mode`/`search.filters` as typed enums (invalid
 * values fail the whole config); this layer parses leniently and reports
 * dropped values so callers can surface them.
 */

import { ATUIN_FILTER_MODES, type AtuinFilterMode } from "./types";

const FILTER_MODE_SET: ReadonlySet<string> = new Set(ATUIN_FILTER_MODES);

/** Parse a raw config value into a pinned filter mode; `undefined` when unknown. */
export function parseFilterMode(value: string): AtuinFilterMode | undefined {
  return FILTER_MODE_SET.has(value) ? (value as AtuinFilterMode) : undefined;
}

export interface DefaultFilterModeInput {
  /** Parsed `filter_mode` (already validated; `undefined` when unset/invalid). */
  filterMode?: AtuinFilterMode;
  /** Parsed `search.filters` entries in configured order. */
  filters: readonly AtuinFilterMode[];
  /** `workspaces` setting (upstream default true). */
  workspaces: boolean;
  /** Whether `cwd` sits inside a VCS repository (`in_vcs_repo` upstream). */
  hasVcsRoot: boolean;
}

/**
 * Effective `default_filter_mode`: `filter_mode` when it appears in
 * `search.filters`, else the first eligible entry of `search.filters`, else
 * `global`. `workspace` is skipped when disabled or outside a VCS repo.
 */
export function resolveDefaultFilterMode(
  input: DefaultFilterModeInput,
): AtuinFilterMode {
  if (
    input.filterMode !== undefined &&
    input.filters.includes(input.filterMode)
  ) {
    return input.filterMode;
  }
  const found = input.filters.find((mode) =>
    mode === "workspace" ? input.hasVcsRoot && input.workspaces : true,
  );
  return found ?? "global";
}
