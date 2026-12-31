/**
 * Port of upstream `atuin_common::secrets` redaction (`secrets.rs` +
 * `secrets/structural.rs`), evaluated through `rregex`.
 *
 * [`redact`] replaces every credential the detector tables can locate with
 * [`REDACTED`], iterating to a fixed point; [`SecretRedactor`] adds the user's
 * own `redact_patterns` and the `BuiltinSecrets` on/off switch. Everything
 * here mirrors the Rust semantics: spans are UTF-8 byte offsets (as `rregex`
 * reports them), the `secret` capture group names the span to replace, spans
 * already equal to the marker are left alone, and overlapping tails are
 * swallowed into the preceding marker.
 */

import { RRegex } from "rregex";

import { detectorRegex, REDACTION_TABLES, tableSet } from "./detectors";
import type { DetectorSpare } from "./detectors.generated";
import {
  compileRustRegex,
  literalsCouldMatch,
  REDACTED,
  spliceRedactions,
  utf8Length,
  type ByteSpan,
} from "./regex";

export { REDACTED };

/** The result of a redaction pass: the text and whether anything changed. */
export interface RedactResult {
  text: string;
  /** `true` iff at least one span was replaced (upstream's `Cow::Owned`). */
  changed: boolean;
}

/** A located span plus its decoded text, for the spare/retain checks. */
interface LocatedSpan extends ByteSpan {
  value: string;
}

const MULTILINE_OPENERS = new Set([
  "|",
  "|-",
  "|+",
  ">",
  ">-",
  ">+",
  "\\",
  "{",
  "[",
]);

/**
 * Upstream `is_multiline_opener`: a YAML/shell block opener (`|`, `<<EOF`)
 * is where a value starts, not the value, so spans consisting of one are
 * not redacted.
 */
function isMultilineOpener(value: string): boolean {
  if (MULTILINE_OPENERS.has(value)) return true;
  if (value.startsWith("<<") || value.startsWith("!!")) return true;
  if (value.length > 1 && value.startsWith("&")) {
    return [...value.slice(1)].every((c) =>
      /[\p{Alphabetic}\p{Nd}\p{Nl}\p{No}_]/u.test(c),
    );
  }
  return false;
}

/** Upstream `structural::is_placeholder`. */
export function isPlaceholder(value: string): boolean {
  const trimmed = value
    .trim()
    .replace(/^["'\\]+|["'\\]+$/g, "")
    .trim();
  if (trimmed.length === 0) return true;

  const lower = asciiLower(trimmed);
  const reference = [
    "$",
    "%",
    "{{",
    "os.environ",
    "process.env",
    "env.",
    "env(",
    "env[",
    "getenv",
  ];
  if (
    reference.some((r) => lower.startsWith(r)) &&
    !isPercentEncoded(trimmed)
  ) {
    return true;
  }

  if (
    trimmed.length > 2 &&
    trimmed.startsWith("<") &&
    trimmed.endsWith(">") &&
    [...trimmed.slice(1, -1)].every(
      (c) => /[A-Za-z]/.test(c) || c === "_" || c === "-" || c === " ",
    )
  ) {
    return true;
  }

  const chars = [...trimmed];
  const first = chars[0] ?? " ";
  if (
    utf8Length(trimmed) >= 3 &&
    "*x.-•".includes(first) &&
    chars.every((c) => c === first)
  ) {
    return true;
  }

  const STAND_INS = new Set([
    "changeme",
    "change_me",
    "change-me",
    "example",
    "password",
    "passwd",
    "secret",
    "token",
    "your_password",
    "your-password",
    "yourpassword",
    "your_token",
    "your_api_key",
    "redacted",
    "placeholder",
    "dummy",
    "undefined",
    "required",
    "optional",
  ]);
  return STAND_INS.has(lower);
}

/** ASCII-only lowercase (Rust `to_ascii_lowercase`). */
function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Upstream `is_percent_encoded`: `%XY...` with hex digits 1 and 2, not ending in `%`. */
function isPercentEncoded(value: string): boolean {
  const hex = (i: number) => {
    const code = value.charCodeAt(i);
    return (
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x46) ||
      (code >= 0x61 && code <= 0x66)
    );
  };
  return (
    value.startsWith("%") &&
    !value.endsWith("%") &&
    value.length > 2 &&
    hex(1) &&
    hex(2)
  );
}

const WORD_TYPES = new Set([
  "str",
  "string",
  "bool",
  "boolean",
  "int",
  "integer",
  "number",
  "float",
  "any",
  "object",
  "bytes",
  "char",
  "none",
  "null",
  "nil",
  "true",
  "false",
]);

/** Upstream `structural::is_word`. */
export function isWord(value: string): boolean {
  const trimmed = value.trim();
  if (isPlaceholder(trimmed)) return true;
  if (
    trimmed.startsWith('"') ||
    trimmed.startsWith("'") ||
    /[0-9]/.test(trimmed)
  ) {
    return false;
  }
  return (
    /[<>\[\]&:(),{};]/.test(trimmed) || WORD_TYPES.has(asciiLower(trimmed))
  );
}

function isSpared(spare: DetectorSpare, value: string): boolean {
  switch (spare) {
    case "nothing":
      return false;
    case "placeholders":
      return isPlaceholder(value);
    case "words":
      return isWord(value);
  }
}

/**
 * One pass over `s`, replacing every credential the redactor's patterns can
 * locate with [`REDACTED`]. Returns `changed: false` when nothing was found
 * (upstream's `Cow::Borrowed`).
 */
function redactOnce(
  s: string,
  builtin: boolean,
  extra: readonly RRegex[],
): RedactResult {
  const spans: LocatedSpan[] = [];

  if (builtin) {
    for (const table of REDACTION_TABLES) {
      // Candidate indices, mirroring upstream `Table::spans`' driver: the
      // prefilter set's matches for the credential formats, every index for
      // the literal-gated and unconditional tables.
      const candidates =
        table.kind === "prefilterSet"
          ? tableSet(table).matches(s)
          : table.slots.map((_, i) => i);
      for (const i of candidates) {
        const slot = table.slots[i]!;
        if (
          table.kind === "literalGated" &&
          !literalsCouldMatch(slot.pattern.literals, s)
        ) {
          continue;
        }
        for (const caps of detectorRegex(slot).capturesAll(s)) {
          const secret = caps.name["secret"];
          if (secret === undefined) continue;
          if (isSpared(slot.pattern.spare, secret.value)) continue;
          // A YAML or shell block opener (`|`, `<<EOF`) is where a value
          // starts, not the value.
          if (isMultilineOpener(secret.value)) continue;
          spans.push({
            start: secret.start,
            end: secret.end,
            value: secret.value,
          });
        }
      }
    }
  }

  // The user's own: the `secret` group where one names it, else the whole match.
  for (const regex of extra) {
    for (const caps of regex.capturesAll(s)) {
      const m = caps.name["secret"] ?? caps.get[0];
      if (m === undefined) continue;
      spans.push({ start: m.start, end: m.end, value: m.value });
    }
  }

  // Text that is already the marker is not a change. This is what makes
  // `redact` idempotent and keeps "changed iff something was taken out" exact.
  const kept = spans.filter(
    (span) => span.end > span.start && span.value !== REDACTED,
  );
  if (kept.length === 0) return { text: s, changed: false };
  return { text: spliceRedactions(s, kept), changed: true };
}

/** Upstream `BuiltinSecrets`. */
export type BuiltinSecrets = "on" | "off";

/**
 * [`redact`], taking out what the user's own patterns match too: a pattern's
 * `secret` group where it names one, else all it matches. Ports upstream
 * `Redactor`.
 */
export class SecretRedactor {
  private readonly extra: RRegex[];
  private readonly builtin: boolean;

  constructor(
    extraPatterns: readonly string[] = [],
    builtin: BuiltinSecrets = "on",
  ) {
    this.extra = extraPatterns.map((source) => compileRustRegex(source));
    this.builtin = builtin === "on";
  }

  /** Whether this redacts anything at all (`Redactor::is_active`). */
  isActive(): boolean {
    return this.builtin || this.extra.length > 0;
  }

  /** See [`redact`]. */
  redact(s: string): RedactResult {
    if (!this.isActive()) return { text: s, changed: false };

    const first = redactOnce(s, this.builtin, this.extra);
    if (!first.changed) return { text: s, changed: false };

    // Two patterns can carve one stretch into spans whose leftovers a second
    // pass captures differently, so iterate until a pass changes nothing.
    // Each pass replaces at least one span that is not already the marker,
    // so this converges in a couple of iterations; the bound is a backstop,
    // not a budget (upstream panics on it under cfg(test), warns otherwise).
    let out = first.text;
    for (let i = 0; i < 8; i++) {
      const next = redactOnce(out, this.builtin, this.extra);
      if (!next.changed) return { text: out, changed: true };
      out = next.text;
    }
    return { text: out, changed: true };
  }

  /**
   * [`redact`], or `null` if there is anything to look for and `s` is longer
   * than `limit` **bytes** (upstream `redact_up_to`). The same text always
   * gives the same answer.
   */
  redactUpTo(s: string, limitBytes: number): RedactResult | null {
    if (utf8Length(s) > limitBytes && this.isActive()) return null;
    return this.redact(s);
  }
}

const DEFAULT_REDACTOR = new SecretRedactor([], "on");

/**
 * Replace every credential [`redact`] can locate in `s` with [`REDACTED`].
 * Returns `changed: false` if and only if nothing was replaced — a stronger
 * condition than [`containsSecret`]: everything replaced was recognised, but
 * a pattern can also match text that doesn't hold a value to remove, and the
 * structural patterns replace what `contains_secret` doesn't recognise.
 */
export function redact(s: string): RedactResult {
  return DEFAULT_REDACTOR.redact(s);
}
