/**
 * Rust-`regex`-crate evaluation through `rregex`.
 *
 * `rregex` is a WebAssembly build of the actual Rust `regex` crate, so the
 * generated detector sources and user `history_filter`/`cwd_filter` patterns
 * evaluate with upstream semantics — including the `(?i-u:...)`, `(?-u:\b)`
 * and `(?<name>...)` syntax that RE2-only engines reject. This is the engine
 * the spec names ("evaluate through `rregex`"); `@kjanat/re2-wasm` was
 * evaluated and rejected because it cannot compile those flag groups.
 *
 * All match offsets returned by `rregex` are UTF-8 **byte** offsets, exactly
 * like the Rust crate's `Match::range`, so span splicing is done on the
 * encoded byte representation.
 */

import { RRegex } from "rregex";

import type { DetectorLiterals } from "./detectors.generated";

/** The marker every located credential span is replaced with (upstream `REDACTED`). */
export const REDACTED = "****";

/** A half-open span of UTF-8 byte offsets into the encoded haystack. */
export interface ByteSpan {
  start: number;
  end: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Compile a Rust `regex`-crate source. Throws the engine's parse error on
 * invalid patterns — callers decide whether that is a config error (user
 * filters) or a generator bug (detector data).
 */
export function compileRustRegex(source: string): RRegex {
  return new RRegex(source);
}

/** UTF-8 byte length of `text` (Rust's `str::len`). */
export function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

/**
 * Upstream `Literals::could_match`: a cheap necessary-condition substring
 * check that lets ordinary commands skip regex compilation entirely.
 */
export function literalsCouldMatch(
  literals: DetectorLiterals,
  haystack: string,
): boolean {
  switch (literals.kind) {
    case "exact":
      return literals.needles.some((needle) => haystack.includes(needle));
    case "asciiCaseInsensitive":
      return literals.needles.some((needle) =>
        containsAsciiIgnoreCase(haystack, needle),
      );
    case "none":
      return true;
  }
}

/**
 * Port of upstream `contains_ascii_ignore_case`: the needle is lowercase
 * ASCII; the haystack matches when some window equals it under ASCII-only
 * case folding (Unicode letters like `K` must not fold to `k`).
 */
export function containsAsciiIgnoreCase(
  haystack: string,
  needleLower: string,
): boolean {
  if (needleLower.length === 0) return true;
  const firstLower = needleLower.charCodeAt(0);
  const firstUpper = asciiUpper(firstLower);
  const needleRest = needleLower.slice(1);

  for (let i = 0; i + needleLower.length <= haystack.length; i++) {
    const code = haystack.charCodeAt(i);
    if (code !== firstLower && code !== firstUpper) continue;
    if (asciiEqIgnoreCase(haystack, i + 1, needleRest)) return true;
  }
  return false;
}

function asciiUpper(code: number): number {
  return code >= 0x61 && code <= 0x7a ? code - 0x20 : code;
}

/** ASCII-only case-insensitive equality of `haystack` at `offset` vs `needle` (already lowercase). */
function asciiEqIgnoreCase(
  haystack: string,
  offset: number,
  needle: string,
): boolean {
  for (let j = 0; j < needle.length; j++) {
    const h = haystack.charCodeAt(offset + j);
    const n = needle.charCodeAt(j);
    const hf = h >= 0x41 && h <= 0x5a ? h + 0x20 : h;
    if (hf !== n) return false;
  }
  return true;
}

/**
 * Splice `REDACTED` over `spans` (UTF-8 byte offsets, any order) and return
 * the result. Mirrors upstream `redact_once`'s splice: spans are sorted by
 * start, overlapping tails are swallowed into the preceding marker rather
 * than emitted raw, and text already equal to the marker is left alone by
 * the caller's retain step.
 */
export function spliceRedactions(
  text: string,
  spans: readonly ByteSpan[],
): string {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const bytes = encoder.encode(text);
  const marker = encoder.encode(REDACTED);

  const chunks: Uint8Array[] = [];
  let cursor = 0;
  for (const span of sorted) {
    if (span.start >= cursor) {
      chunks.push(bytes.subarray(cursor, span.start), marker);
      cursor = span.end;
    } else if (span.end > cursor) {
      cursor = span.end;
    }
  }
  chunks.push(bytes.subarray(cursor));

  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return decoder.decode(out);
}
