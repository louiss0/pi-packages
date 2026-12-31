/**
 * Targeted textual update of `sync_address` / `sync_protocol` in Atuin's
 * `config.toml`, mirroring the spirit of upstream's comment-preserving config
 * edits (`crates/atuin/src/command/client/config/`): only the two scalar
 * string values are rewritten in place; every other byte — comments, key
 * order, whitespace, unrelated tables — is preserved.
 *
 * The scanner is a small TOML-aware line reader, not a full parser:
 *
 * - Only bare `key = "value"` lines before the first `[table]` header are
 *   candidates, because TOML keys after a header belong to that table and
 *   dotted keys like `sync.sync_address` are a different key entirely.
 * - `#` inside a quoted string is not a comment; string spans (basic `"…"`,
 *   literal `'…'`, and the `"""`/`'''` multiline forms) are tracked so a
 *   `sync_address = …` lookalike inside a string value is never touched.
 * - A multiline (`"""`/`'''`) value for a target key, or a non-string value,
 *   is left unchanged and reported in `notes` rather than rewritten blindly.
 * - Missing keys are inserted before the first table header (still root
 *   scope), or appended at end of file when the file has no tables.
 */

export type SyncProtocolValue = "auto" | "hub" | "legacy";

export interface SyncConfigUpdates {
  syncAddress?: string;
  syncProtocol?: SyncProtocolValue;
}

export interface AppliedConfigUpdate {
  key: "sync_address" | "sync_protocol";
  action: "updated" | "inserted";
  /** Decoded previous value for `updated` rows. */
  previous?: string;
}

export interface SyncConfigEditPlan {
  /** The new file content; identical to the input when nothing changed. */
  content: string;
  changed: boolean;
  applied: AppliedConfigUpdate[];
  /** Non-fatal observations (multiline values, duplicates, …). */
  notes: string[];
}

const TARGET_KEYS = new Set(["sync_address", "sync_protocol"]);

/** A TOML table/array header line: `[name]`, `[a.b]`, `[[name]]` + comment. */
const TABLE_HEADER_RE = /^\s*\[+[^\][\n]+\]+\s*(#.*)?$/;
/** A bare TOML key (unquoted, no dots). */
const BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;

interface LineScan {
  /** Set when the line opens a `"""`/`'''` string still open at EOL. */
  multilineOpen: string | undefined;
  isTableHeader: boolean;
  /** Bare key name when the line is `key = …` outside any string. */
  key: string | undefined;
  /** Offset of the first character of the value (after `=` and spaces). */
  valueStart: number;
  /** Set when the value is a single-line quoted string. */
  valueIsString: boolean;
  /** Exclusive end offset of the quoted literal (past the closing quote). */
  valueEnd: number;
  /** Decoded contents of the quoted literal. */
  valueDecoded: string | undefined;
}

const EMPTY_SCAN: LineScan = {
  multilineOpen: undefined,
  isTableHeader: false,
  key: undefined,
  valueStart: 0,
  valueIsString: false,
  valueEnd: 0,
  valueDecoded: undefined,
};

/** Find the closing delimiter of a TOML string starting the search at `from`. */
function findStringClose(
  line: string,
  from: number,
  delim: string,
  escapes: boolean,
): number {
  let i = from;
  while (i < line.length) {
    if (escapes && line[i] === "\\") {
      i += 2;
      continue;
    }
    if (delim.length === 1) {
      if (line[i] === delim) return i;
    } else if (line.startsWith(delim, i)) {
      return i;
    }
    i++;
  }
  return -1;
}

/** Decode a single-line TOML basic (`"…"`) or literal (`'…'`) string. */
function decodeTomlString(raw: string, quote: '"' | "'"): string | undefined {
  if (raw.length < 2 || !raw.endsWith(quote)) return undefined;
  const inner = raw.slice(1, -1);
  if (quote === "'") return inner;
  // Basic string: decode the escapes TOML defines. Anything exotic yields
  // undefined so the caller leaves the line untouched.
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const esc = inner[++i];
    switch (esc) {
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      case "/":
        out += "/";
        break;
      case "b":
        out += "\b";
        break;
      case "t":
        out += "\t";
        break;
      case "n":
        out += "\n";
        break;
      case "f":
        out += "\f";
        break;
      case "r":
        out += "\r";
        break;
      case "u":
      case "U": {
        const len = esc === "u" ? 4 : 8;
        const hex = inner.slice(i + 1, i + 1 + len);
        if (hex.length !== len || !/^[0-9A-Fa-f]+$/.test(hex)) {
          return undefined;
        }
        out += String.fromCodePoint(Number.parseInt(hex, 16));
        i += len;
        break;
      }
      default:
        return undefined;
    }
  }
  return out;
}

/**
 * Scan one line for TOML structure: the first `=` outside strings/comments,
 * the bare key before it, and the value's quoted-literal span when the value
 * is a single-line string. Multiline string openers are reported so the
 * caller can skip subsequent lines.
 */
function scanLine(line: string): LineScan {
  const n = line.length;
  let i = 0;
  let equalsAt = -1;

  // Find the first `=` outside strings and comments.
  while (i < n) {
    const ch = line[i];
    if (ch === "#") break;
    if (ch === '"' || ch === "'") {
      const triple = line.startsWith(ch.repeat(3), i);
      const delim = triple ? ch.repeat(3) : ch;
      const close = findStringClose(line, i + delim.length, delim, ch === '"');
      if (close === -1) {
        // Only `"""`/`'''` can legally span lines; an unterminated single-line
        // string is invalid TOML — treat the rest of the line as opaque.
        return triple ? { ...EMPTY_SCAN, multilineOpen: delim } : EMPTY_SCAN;
      }
      i = close + delim.length;
      continue;
    }
    if (ch === "=") {
      equalsAt = i;
      break;
    }
    i++;
  }

  if (equalsAt === -1) {
    return {
      ...EMPTY_SCAN,
      isTableHeader: TABLE_HEADER_RE.test(line),
    };
  }

  // The key must be the entire trimmed text before `=` to be a bare key;
  // `sync.sync_address` or `"sync_address"` are different TOML keys.
  const before = line.slice(0, equalsAt).trim();
  if (!BARE_KEY_RE.test(before)) {
    return EMPTY_SCAN;
  }

  let j = equalsAt + 1;
  while (j < n && (line[j] === " " || line[j] === "\t")) j++;

  const scan: LineScan = {
    multilineOpen: undefined,
    isTableHeader: false,
    key: before,
    valueStart: j,
    valueIsString: false,
    valueEnd: j,
    valueDecoded: undefined,
  };

  const vch = line[j];
  if (vch === '"' || vch === "'") {
    const triple = line.startsWith(vch.repeat(3), j);
    if (triple) {
      const delim = vch.repeat(3);
      const close = findStringClose(line, j + 3, delim, vch === '"');
      if (close === -1) {
        scan.multilineOpen = delim;
        return scan;
      }
      // Multiline value closed on the same line: leave untouched.
      scan.valueEnd = close + 3;
      return scan;
    }
    const close = findStringClose(line, j + 1, vch, vch === '"');
    if (close !== -1) {
      scan.valueIsString = true;
      scan.valueEnd = close + 1;
      scan.valueDecoded = decodeTomlString(
        line.slice(j, close + 1),
        vch as '"' | "'",
      );
    } else {
      scan.valueEnd = n;
    }
  }
  return scan;
}

/**
 * Net `[`/`]` bracket delta outside strings and comments. TOML arrays may
 * span lines; tracking depth keeps `[lookalike]` array elements from being
 * mistaken for table headers.
 */
function bracketDelta(line: string): number {
  let delta = 0;
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line[i];
    if (ch === "#") break;
    if (ch === '"' || ch === "'") {
      const triple = line.startsWith(ch.repeat(3), i);
      const delim = triple ? ch.repeat(3) : ch;
      const close = findStringClose(line, i + delim.length, delim, ch === '"');
      if (close === -1) return delta;
      i = close + delim.length;
      continue;
    }
    if (ch === "[") delta++;
    else if (ch === "]") delta--;
    i++;
  }
  return delta;
}

/** Encode a string as a TOML basic string literal (with quotes). */
export function tomlBasicString(value: string): string {
  let out = '"';
  for (const ch of value) {
    switch (ch) {
      case '"':
        out += '\\"';
        break;
      case "\\":
        out += "\\\\";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\r":
        out += "\\r";
        break;
      case "\t":
        out += "\\t";
        break;
      case "\b":
        out += "\\b";
        break;
      case "\f":
        out += "\\f";
        break;
      default: {
        const cp = ch.codePointAt(0) ?? 0;
        if (cp < 0x20 || cp === 0x7f) {
          out += `\\u${cp.toString(16).padStart(4, "0")}`;
        } else {
          out += ch;
        }
      }
    }
  }
  return `${out}"`;
}

function updateValue(
  updates: SyncConfigUpdates,
  key: "sync_address" | "sync_protocol",
): string | undefined {
  return key === "sync_address" ? updates.syncAddress : updates.syncProtocol;
}

/**
 * Compute the edited `config.toml` content for the requested updates.
 * Pure: never touches the filesystem.
 */
export function planSyncConfigUpdate(
  content: string,
  updates: SyncConfigUpdates,
): SyncConfigEditPlan {
  const wanted = new Map<
    "sync_address" | "sync_protocol",
    { literal: string; decoded: string }
  >();
  for (const key of ["sync_address", "sync_protocol"] as const) {
    const value = updateValue(updates, key);
    if (value !== undefined) {
      wanted.set(key, { literal: tomlBasicString(value), decoded: value });
    }
  }

  const applied: AppliedConfigUpdate[] = [];
  const notes: string[] = [];
  if (wanted.size === 0) {
    return { content, changed: false, applied, notes };
  }

  const lines = content.split("\n");
  const out: string[] = [];
  const remaining = new Map(wanted);
  let inTable = false;
  let inMultiline: string | undefined;
  let arrayDepth = 0;
  /** Position in `out` where missing keys should be inserted. */
  let insertAt = -1;

  for (const line of lines) {
    if (inMultiline !== undefined) {
      // Inside a multiline string: a line is "closed" when it contains the
      // delimiter. Content after the delimiter on the same line is rare and
      // harmless to ignore for our purposes.
      if (line.includes(inMultiline)) inMultiline = undefined;
      out.push(line);
      continue;
    }

    if (arrayDepth > 0) {
      // Inside a multiline array value: elements are not key/value lines.
      arrayDepth += bracketDelta(line);
      out.push(line);
      continue;
    }

    const scan = scanLine(line);
    const delta = bracketDelta(line);

    if (scan.multilineOpen !== undefined) {
      inMultiline = scan.multilineOpen;
      out.push(line);
      continue;
    }

    if (!inTable && scan.isTableHeader) {
      inTable = true;
      if (insertAt === -1) insertAt = out.length;
    }

    let outLine = line;
    const target =
      !inTable &&
      scan.key !== undefined &&
      TARGET_KEYS.has(scan.key) &&
      remaining.has(scan.key as "sync_address" | "sync_protocol")
        ? (scan.key as "sync_address" | "sync_protocol")
        : undefined;

    if (target !== undefined) {
      const want = remaining.get(target);
      remaining.delete(target);
      if (
        want !== undefined &&
        scan.valueIsString &&
        scan.valueDecoded !== undefined
      ) {
        if (scan.valueDecoded !== want.decoded) {
          outLine = `${line.slice(0, scan.valueStart)}${want.literal}${line.slice(scan.valueEnd)}`;
          applied.push({
            key: target,
            action: "updated",
            previous: scan.valueDecoded,
          });
        }
        // Already the desired value: outLine stays the original line.
      } else {
        notes.push(
          `${target} has a non-single-line-string value; left unchanged — edit config.toml manually`,
        );
      }
    }

    out.push(outLine);
    arrayDepth += delta;
  }

  if (arrayDepth !== 0 || inMultiline !== undefined) {
    notes.push(
      "config.toml appears to have an unclosed array or multiline string; inserted keys may be misplaced — validate the file",
    );
  }

  // Insert keys that were never found. Prefer the slot before the first
  // table header so they stay in the root table; otherwise append at EOF,
  // ahead of the trailing "" element produced by a final newline.
  if (remaining.size > 0) {
    const insertLines: string[] = [];
    for (const key of ["sync_address", "sync_protocol"] as const) {
      const want = remaining.get(key);
      if (want !== undefined) {
        insertLines.push(`${key} = ${want.literal}`);
        applied.push({ key, action: "inserted" });
      }
    }
    let at = insertAt !== -1 ? insertAt : out.length;
    if (insertAt === -1 && out.length > 0 && out[out.length - 1] === "") {
      at = out.length - 1;
    }
    out.splice(at, 0, ...insertLines);
  }

  const changed = applied.length > 0;
  return {
    content: changed ? out.join("\n") : content,
    changed,
    applied,
    notes,
  };
}
