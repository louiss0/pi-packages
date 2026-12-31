/**
 * The pinned Atuin 18.30.x secret detectors, evaluated through `rregex`.
 *
 * `detectors.generated.ts` is produced by `scripts/generate-secret-detectors.ts`
 * from the vendored upstream sources; this module compiles them lazily —
 * mirroring upstream's `OnceLock` slots — so ordinary commands pay only the
 * literal-prefilter substring checks and compile zero regexes.
 *
 * `containsSecret` ports upstream `atuin_common::secrets::contains_secret`:
 * it decides whether a command is kept out of history (`secrets_filter`),
 * recognising only the credential *formats* — the structural and named-value
 * patterns redact output but never drop a command.
 */

import { RRegex, RRegexSet } from "rregex";

import {
  NAMED_PATTERNS,
  SECRET_PATTERNS,
  STRUCTURAL_PATTERNS,
  VENDOR_PATTERNS,
  type DetectorPattern,
} from "./detectors.generated";
import { compileRustRegex, literalsCouldMatch } from "./regex";

/** Patterns `contains_secret` recognises: the credential formats. */
export const HISTORY_PATTERNS: readonly DetectorPattern[] = [
  ...SECRET_PATTERNS,
  ...VENDOR_PATTERNS,
];

export interface DetectorSlot {
  pattern: DetectorPattern;
  /** Lazily compiled `prefilter ?? rustRegex` for `contains_secret`. */
  match?: RRegex;
  /** Lazily compiled full `rustRegex` for redaction spans. */
  full?: RRegex;
}

function makeSlots(patterns: readonly DetectorPattern[]): DetectorSlot[] {
  return patterns.map((pattern) => ({ pattern }));
}

const SECRET_SLOTS = makeSlots(SECRET_PATTERNS);
const VENDOR_SLOTS = makeSlots(VENDOR_PATTERNS);

/**
 * `contains_secret`'s slots: the credential formats. Shared with the
 * redaction tables below, so a pattern whose match regex *is* its full regex
 * (every pattern without a `prefilter`, i.e. all vendor formats) compiles
 * once — upstream shares the same `OnceLock` slots between the two entry
 * points.
 */
const HISTORY_SLOTS: DetectorSlot[] = [...SECRET_SLOTS, ...VENDOR_SLOTS];

/**
 * How a redaction table picks the patterns to run on a haystack, mirroring
 * upstream `Table`:
 *
 * - `"prefilterSet"`: an `RRegexSet` over each pattern's
 *   `prefilter ?? rustRegex` picks candidates in one scan (the credential
 *   formats); each candidate's full regex then reports capture spans.
 * - `"literalGated"`: each pattern's `literals` prefilter gates its own
 *   lazily compiled full regex (the vendor formats).
 * - `"all"`: every pattern runs unconditionally (the structural and
 *   named-value patterns — their `literals` are `none`, and upstream's eager
 *   table does not consult them anyway).
 */
export type RedactionTableKind = "prefilterSet" | "literalGated" | "all";

export interface RedactionTable {
  kind: RedactionTableKind;
  slots: DetectorSlot[];
  /** `"prefilterSet"` tables only: lazily built candidate set. */
  set?: RRegexSet;
}

function makeTable(
  kind: RedactionTableKind,
  slots: DetectorSlot[],
): RedactionTable {
  return { kind, slots };
}

/**
 * The tables [`redact`] scans with, in upstream `REDACTION` order: the
 * credential formats behind a regex set, the vendor formats literal-gated,
 * then the structural and named-value patterns. `spare` is per-pattern
 * (`DetectorPattern.spare`).
 */
export const REDACTION_TABLES: readonly RedactionTable[] = [
  makeTable("prefilterSet", SECRET_SLOTS),
  makeTable("literalGated", VENDOR_SLOTS),
  makeTable("all", [
    ...makeSlots(STRUCTURAL_PATTERNS),
    ...makeSlots(NAMED_PATTERNS),
  ]),
];

/** The `contains_secret` match regex for one history pattern (lazy). */
export function historyMatchRegex(slot: DetectorSlot): RRegex {
  slot.match ??=
    slot.pattern.prefilter === null && slot.full !== undefined
      ? // No prefilter: the match regex *is* the full detector regex, shared
        // with redaction exactly like upstream's vendor `OnceLock` slots.
        slot.full
      : compileRustRegex(slot.pattern.prefilter ?? slot.pattern.rustRegex);
  return slot.match;
}

/** The full detector regex for one redaction-table pattern (lazy). */
export function detectorRegex(slot: DetectorSlot): RRegex {
  slot.full ??=
    slot.pattern.prefilter === null && slot.match !== undefined
      ? slot.match
      : compileRustRegex(slot.pattern.rustRegex);
  return slot.full;
}

/** The candidate set for a `"prefilterSet"` table (lazy). */
export function tableSet(table: RedactionTable): RRegexSet {
  table.set ??= new RRegexSet(
    table.slots.map((slot) => slot.pattern.prefilter ?? slot.pattern.rustRegex),
  );
  return table.set;
}

/**
 * Whether `haystack` contains anything that looks like it involves a
 * credential. Literal prefilters run first; a pattern's regex compiles only
 * after its literals match, exactly like upstream's `OnceLock` slots.
 */
export function containsSecret(haystack: string): boolean {
  for (const slot of HISTORY_SLOTS) {
    if (!literalsCouldMatch(slot.pattern.literals, haystack)) continue;
    if (historyMatchRegex(slot).isMatch(haystack)) return true;
  }
  return false;
}
