/**
 * Generates `shared/secrets/detectors.generated.ts` from the vendored, pinned
 * Atuin secret-detector sources under `vendor/atuin/`.
 *
 * The upstream definitions are Rust: `Pattern` structs whose `regex`,
 * `prefilter`, `literals` and `tests` fields are built with `concat!` and a
 * handful of local `macro_rules!` helpers. This script implements just enough
 * of the Rust expression/macro language to expand those fields, then emits the
 * result as TypeScript data. Regex sources are emitted verbatim (Rust `regex`
 * crate syntax) and evaluated as-is through `rregex`, a WebAssembly build of
 * that same crate (`shared/secrets/regex.ts`).
 *
 * Run: `pnpm exec tsx scripts/generate-secret-detectors.ts`
 * Nx:  `pnpm nx run pi-completion-atuin:generate-detectors`
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, "..");
const VENDOR = join(
  PKG,
  "vendor",
  "atuin",
  "v18.30.0",
  "crates",
  "atuin-common",
  "src",
);
const OUT = join(PKG, "shared", "secrets", "detectors.generated.ts");

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

type GroupOpen = "(" | "[" | "{";
interface GroupTok {
  k: "group";
  open: GroupOpen;
  inner: Tok[];
}
interface StrTok {
  k: "str";
  v: string;
}
interface IdentTok {
  k: "ident";
  v: string;
}
interface PunctTok {
  k: "punct";
  v: string;
}
interface NumTok {
  k: "num";
  v: string;
}
type Tok = GroupTok | StrTok | IdentTok | PunctTok | NumTok;

const GROUP_CLOSE: Record<GroupOpen, string> = { "(": ")", "[": "]", "{": "}" };

function isIdentStart(c: string): boolean {
  return /[A-Za-z_]/.test(c);
}
function isIdentChar(c: string): boolean {
  return /[A-Za-z0-9_]/.test(c);
}

/** Cooked Rust string body -> value. Handles escapes and `\`-newline continuations. */
function unescapeCooked(body: string): string {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c !== "\\") {
      out += c;
      continue;
    }
    const n = body[i + 1];
    if (n === undefined) throw new Error("trailing backslash in string");
    switch (n) {
      case "\\":
        out += "\\";
        i++;
        break;
      case '"':
        out += '"';
        i++;
        break;
      case "'":
        out += "'";
        i++;
        break;
      case "n":
        out += "\n";
        i++;
        break;
      case "r":
        out += "\r";
        i++;
        break;
      case "t":
        out += "\t";
        i++;
        break;
      case "0":
        out += "\0";
        i++;
        break;
      case "x": {
        const hex = body.slice(i + 2, i + 4);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
          throw new Error(`bad \\x escape in string: ${JSON.stringify(body)}`);
        }
        out += String.fromCharCode(parseInt(hex, 16));
        i += 3;
        break;
      }
      case "u": {
        if (body[i + 2] !== "{")
          throw new Error(`bad \\u escape in string: ${JSON.stringify(body)}`);
        const end = body.indexOf("}", i + 3);
        if (end < 0) throw new Error("unterminated \\u{ in string");
        const hex = body.slice(i + 3, end);
        if (!/^[0-9a-fA-F]+$/.test(hex)) throw new Error("bad \\u{...} escape");
        out += String.fromCodePoint(parseInt(hex, 16));
        i = end;
        break;
      }
      case "\n": {
        // Rust string continuation: skip the newline and leading whitespace of the next line.
        i++;
        while (i + 1 < body.length && /[ \t]/.test(body[i + 1]!)) i++;
        break;
      }
      default:
        throw new Error(`unsupported escape \\${n} in string`);
    }
  }
  return out;
}

const MULTI_PUNCT = [
  "::",
  "=>",
  "->",
  "..=",
  "...",
  "<<=",
  ">>=",
  "<<",
  ">>",
  "<=",
  ">=",
  "==",
  "!=",
  "&&",
  "||",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
];
const SINGLE_PUNCT = "$#@&|!~%^*+-=<>?/\\:;,.";

/** Tokenize a whole file; groups become nested `group` tokens. */
function tokenizeAll(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  const n = src.length;

  function readStringAt(pos: number): { v: string; next: number } {
    const c = src[pos]!;
    if (c === '"') {
      let j = pos + 1;
      let body = "";
      while (j < n && src[j] !== '"') {
        if (src[j] === "\\") {
          body += src[j]! + (src[j + 1] ?? "");
          j += 2;
        } else {
          body += src[j]!;
          j++;
        }
      }
      if (j >= n) {
        throw new Error(
          `unterminated string at ${pos}: ${JSON.stringify(src.slice(Math.max(0, pos - 60), pos + 60))}`,
        );
      }
      return { v: unescapeCooked(body), next: j + 1 };
    }
    // raw string r"..." / r#"..."# / r##"..."## ...
    let j = pos + 1;
    let hashes = 0;
    while (src[j] === "#") {
      hashes++;
      j++;
    }
    if (src[j] !== '"') throw new Error("bad raw string");
    const close = '"' + "#".repeat(hashes);
    const end = src.indexOf(close, j + 1);
    if (end < 0) throw new Error("unterminated raw string");
    return { v: src.slice(j + 1, end), next: end + close.length };
  }

  /** If src[pos] starts a string literal, return it; else null. */
  function stringAt(pos: number): { v: string; next: number } | null {
    const c = src[pos]!;
    if (c === '"') return readStringAt(pos);
    if (c === "r") {
      let j = pos + 1;
      let hashes = 0;
      while (src[j] === "#") {
        hashes++;
        j++;
      }
      if (src[j] === '"') return readStringAt(pos);
    }
    return null;
  }

  while (i < n) {
    const c = src[i]!;
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth--;
          i += 2;
        } else i++;
      }
      if (depth !== 0) throw new Error("unterminated block comment");
      continue;
    }
    const str = stringAt(i);
    if (str) {
      toks.push({ k: "str", v: str.v });
      i = str.next;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      const close = GROUP_CLOSE[c];
      // Scan for the matching close, tracking nested groups, strings and comments.
      let depth = 1;
      let j = i + 1;
      let state: "code" | "line" | "block" | "str" | "raw" = "code";
      let blockDepth = 0;
      let rawClose = "";
      while (j < n) {
        const ch = src[j]!;
        if (state === "line") {
          if (ch === "\n") state = "code";
          j++;
          continue;
        }
        if (state === "block") {
          if (ch === "/" && src[j + 1] === "*") {
            blockDepth++;
            j += 2;
          } else if (ch === "*" && src[j + 1] === "/") {
            blockDepth--;
            j += 2;
            if (blockDepth === 0) state = "code";
          } else j++;
          continue;
        }
        if (state === "str") {
          if (ch === "\\") j += 2;
          else if (ch === '"') {
            state = "code";
            j++;
          } else j++;
          continue;
        }
        if (state === "raw") {
          if (src.startsWith(rawClose, j)) {
            state = "code";
            j += rawClose.length;
          } else j++;
          continue;
        }
        // code
        if (ch === "/" && src[j + 1] === "/") {
          state = "line";
          j += 2;
          continue;
        }
        if (ch === "/" && src[j + 1] === "*") {
          state = "block";
          blockDepth = 1;
          j += 2;
          continue;
        }
        const inner = stringAt(j);
        if (inner && inner.next > j) {
          // distinguish cooked vs raw for state tracking
          if (src[j] === '"') {
            state = "str";
            j++;
          } else {
            state = "raw";
            // recompute rawClose
            let k = j + 1;
            let hashes = 0;
            while (src[k] === "#") {
              hashes++;
              k++;
            }
            rawClose = '"' + "#".repeat(hashes);
            j = k + 1;
          }
          continue;
        }
        // char literal or lifetime — skip so brackets/quotes inside don't confuse depth
        if (ch === "'") {
          if (src[j + 1] === "\\") {
            // escaped char literal: '\n', '\'', '\"', '\u{...}' — scan to closing '
            let k = j + 2;
            if (src[k] === "u") {
              while (k < n && src[k] !== "'") k++;
            } else {
              k++;
              while (k < n && src[k] !== "'") k++;
            }
            if (src[k] === "'") {
              j = k + 1;
              continue;
            }
          } else {
            // 'x' char literal iff exactly one char then closing quote
            const k = j + 1;
            if (k < n && src[k + 1] === "'") {
              j = k + 2;
              continue;
            }
          }
          // lifetime 'ident — just the quote char itself
          j++;
          continue;
        }
        if (ch === "(" || ch === "[" || ch === "{") {
          depth++;
          j++;
          continue;
        }
        if (ch === ")" || ch === "]" || ch === "}") {
          depth--;
          if (depth === 0) break;
          j++;
          continue;
        }
        j++;
      }
      if (depth !== 0 || j >= n)
        throw new Error(`unterminated group opened at offset ${i}`);
      toks.push({
        k: "group",
        open: c,
        inner: tokenizeAll(src.slice(i + 1, j)),
      });
      i = j + 1;
      continue;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < n && isIdentChar(src[j]!)) j++;
      toks.push({ k: "ident", v: src.slice(i, j) });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[0-9a-zA-Z_.]/.test(src[j]!)) j++;
      toks.push({ k: "num", v: src.slice(i, j) });
      i = j;
      continue;
    }
    // char literal 'x' / '\n' / '\u{..}' vs lifetime 'ident
    if (c === "'") {
      if (src[i + 1] === "\\") {
        // escaped char literal: scan to closing '
        let j = i + 2;
        if (src[j] === "u") {
          while (j < n && src[j] !== "'") j++;
        } else {
          j++; // skip escape char(s) roughly
          while (j < n && src[j] !== "'") j++;
        }
        if (src[j] === "'") {
          toks.push({ k: "num", v: src.slice(i, j + 1) });
          i = j + 1;
          continue;
        }
      } else {
        // 'x' char literal iff exactly one char then closing quote
        if (i + 2 < n && src[i + 2] === "'") {
          toks.push({ k: "num", v: src.slice(i, i + 3) });
          i += 3;
          continue;
        }
        // otherwise a lifetime: emit ' as punct, ident follows naturally
        toks.push({ k: "punct", v: "'" });
        i++;
        continue;
      }
      // fallthrough: treat ' as punct
      toks.push({ k: "punct", v: "'" });
      i++;
      continue;
    }
    let matched = false;
    for (const p of MULTI_PUNCT) {
      if (src.startsWith(p, i)) {
        toks.push({ k: "punct", v: p });
        i += p.length;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    if (SINGLE_PUNCT.includes(c)) {
      toks.push({ k: "punct", v: c });
      i++;
      continue;
    }
    throw new Error(`unexpected character ${JSON.stringify(c)} at offset ${i}`);
  }
  return toks;
}

// ---------------------------------------------------------------------------
// Token helpers
// ---------------------------------------------------------------------------

function isPunct(t: Tok | undefined, v: string): boolean {
  return !!t && t.k === "punct" && t.v === v;
}
function isIdent(t: Tok | undefined, v?: string): boolean {
  return !!t && t.k === "ident" && (v === undefined || t.v === v);
}

function describe(toks: Tok[]): string {
  return toks
    .map((t) => {
      if (t.k === "str") return `str(${JSON.stringify(t.v.slice(0, 48))})`;
      if (t.k === "ident") return t.v;
      if (t.k === "punct") return t.v;
      if (t.k === "num") return t.v;
      return `${t.open}…${GROUP_CLOSE[t.open]}`;
    })
    .join(" ");
}

/** Split a token list on top-level commas (commas inside group tokens don't count). */
function splitCommas(toks: Tok[]): Tok[][] {
  const out: Tok[][] = [];
  let cur: Tok[] = [];
  for (const t of toks) {
    if (isPunct(t, ",")) {
      out.push(cur);
      cur = [];
    } else cur.push(t);
  }
  if (cur.length > 0) out.push(cur);
  return out.filter((part) => part.length > 0);
}

// ---------------------------------------------------------------------------
// macro_rules! support
// ---------------------------------------------------------------------------

interface MacroDef {
  params: string[];
  body: Tok[];
}

function parseMacroDefs(toks: Tok[]): Map<string, MacroDef> {
  const macros = new Map<string, MacroDef>();
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (!isIdent(t, "macro_rules")) continue;
    const bang = toks[i + 1];
    const nameTok = toks[i + 2];
    const bodyGroup = toks[i + 3];
    if (
      !isPunct(bang, "!") ||
      !isIdent(nameTok) ||
      !bodyGroup ||
      bodyGroup.k !== "group" ||
      bodyGroup.open !== "{"
    ) {
      throw new Error(`malformed macro_rules at token ${i}`);
    }
    const name = (nameTok as IdentTok).v;
    const arms = bodyGroup.inner;
    // Each arm is three siblings: ( matcher ) => transcriber ;
    let def: MacroDef | null = null;
    for (let a = 0; a + 2 < arms.length; a++) {
      const matcherGroup = arms[a]!;
      if (matcherGroup.k !== "group" || matcherGroup.open !== "(") continue;
      if (!isPunct(arms[a + 1], "=>")) continue;
      const transcriberTok = arms[a + 2]!;
      if (transcriberTok.k !== "group") continue;
      const matcher = matcherGroup.inner;
      const params: string[] = [];
      for (let k = 0; k < matcher.length; k++) {
        const mt = matcher[k]!;
        if (isPunct(mt, "$") && matcher[k + 1]?.k === "ident") {
          params.push((matcher[k + 1] as IdentTok).v);
          k++;
          // skip `:frag` pairs
          while (k + 1 < matcher.length && isPunct(matcher[k + 1], ":")) {
            k += 2;
          }
        }
      }
      if (def === null) def = { params, body: transcriberTok.inner };
      a += 2;
    }
    if (!def) throw new Error(`macro_rules! ${name} has no usable arm`);
    macros.set(name, def);
    i += 3;
  }
  return macros;
}

// ---------------------------------------------------------------------------
// Expression evaluation
// ---------------------------------------------------------------------------

type LitKind = "exact" | "asciiCaseInsensitive" | "none";
interface LiteralsVal {
  kind: LitKind;
  needles: string[];
}
interface TestVal {
  input: string;
  redacted: string;
}

class EvalContext {
  macros = new Map<string, MacroDef>();
  depth = 0;

  constructor(sources: string[]) {
    for (const src of sources) {
      for (const [name, def] of parseMacroDefs(tokenizeAll(src))) {
        if (this.macros.has(name)) throw new Error(`duplicate macro ${name}`);
        this.macros.set(name, def);
      }
    }
  }

  eval(toks: Tok[]): unknown {
    if (this.depth > 200) throw new Error("macro expansion too deep");
    this.depth++;
    try {
      return this.evalInner(toks);
    } finally {
      this.depth--;
    }
  }

  private evalInner(toks: Tok[]): unknown {
    if (toks.length === 0) throw new Error("empty expression");
    const first = toks[0]!;

    if (toks.length === 1 && first.k === "str") return first.v;

    // Parenthesized expression
    if (first.k === "group" && first.open === "(") {
      return this.eval(first.inner);
    }

    // `&` prefix: `&[ ... ]` arrays
    if (isPunct(first, "&")) {
      const rest = toks.slice(1);
      if (
        rest.length === 1 &&
        rest[0]!.k === "group" &&
        rest[0]!.open === "["
      ) {
        return splitCommas(rest[0]!.inner).map((el) => this.eval(el));
      }
      throw new Error(`unsupported & expression: ${describe(toks)}`);
    }

    if (first.k !== "ident")
      throw new Error(`unsupported expression start: ${describe(toks)}`);

    // Literals::Exact(&[...]) / Literals::AsciiCaseInsensitive(&[...]) / Literals::None
    if (first.v === "Literals" && isPunct(toks[1], "::")) {
      const variant = toks[2];
      if (!isIdent(variant)) throw new Error("bad Literals path");
      if (variant.v === "None")
        return { kind: "none", needles: [] } satisfies LiteralsVal;
      const argGroup = toks[3];
      const inner = argGroup && argGroup.k === "group" ? argGroup.inner : null;
      if (!inner) throw new Error(`Literals::${variant.v} needs an argument`);
      // inner should be: & [ "a", "b" ]
      let arr = inner;
      if (isPunct(arr[0], "&")) arr = arr.slice(1);
      if (arr.length !== 1 || arr[0]!.k !== "group" || arr[0]!.open !== "[") {
        throw new Error(
          `Literals::${variant.v} argument is not &[...]: ${describe(inner)}`,
        );
      }
      const needles: string[] = [];
      for (const el of splitCommas(arr[0]!.inner)) {
        const s = this.eval(el);
        if (typeof s !== "string")
          throw new Error("literals needle is not a string");
        needles.push(s);
      }
      const kind: LitKind =
        variant.v === "Exact"
          ? "exact"
          : variant.v === "AsciiCaseInsensitive"
            ? "asciiCaseInsensitive"
            : (() => {
                throw new Error(`unknown Literals variant ${variant.v}`);
              })();
      return { kind, needles } satisfies LiteralsVal;
    }

    // Some(expr) / None
    if (first.v === "Some" && toks[1]?.k === "group") {
      return this.eval((toks[1] as GroupTok).inner);
    }
    if (first.v === "None") return null;

    // Test { input: ..., redacted: ... }
    if (first.v === "Test" && toks[1]?.k === "group") {
      const fields = parseStructFields((toks[1] as GroupTok).inner);
      const input = this.eval(fields.get("input") ?? []);
      const redacted = this.eval(fields.get("redacted") ?? []);
      if (typeof input !== "string" || typeof redacted !== "string") {
        throw new Error("Test fields must be strings");
      }
      return { input, redacted } satisfies TestVal;
    }

    // REDACTED constant
    if (first.v === "REDACTED") return "****";

    // Macro call: ident ! ( args ) — concat! is builtin, the rest are macro_rules!
    if (isPunct(toks[1], "!") && toks[2]?.k === "group") {
      const name = first.v;
      const argGroup = toks[2] as GroupTok;
      if (name === "concat") {
        const args = splitCommas(argGroup.inner).map((a) => this.eval(a));
        for (const a of args) {
          if (typeof a !== "string") {
            throw new Error(
              `concat! arg is not a string: ${describe(argGroup.inner)}`,
            );
          }
        }
        return (args as string[]).join("");
      }
      const def = this.macros.get(name);
      if (!def) throw new Error(`unknown macro ${name}() in expression`);
      const argLists = splitCommas(argGroup.inner);
      if (argLists.length !== def.params.length) {
        throw new Error(
          `macro ${name} expects ${def.params.length} args, got ${argLists.length}`,
        );
      }
      const expanded = substitute(def.body, def.params, argLists);
      return this.eval(expanded);
    }

    throw new Error(`unsupported expression: ${describe(toks)}`);
  }
}

/** Replace `$param` token pairs in `body` with the given argument token lists. */
function substitute(body: Tok[], params: string[], args: Tok[][]): Tok[] {
  const out: Tok[] = [];
  for (let i = 0; i < body.length; i++) {
    const t = body[i]!;
    if (isPunct(t, "$") && body[i + 1]?.k === "ident") {
      const idx = params.indexOf((body[i + 1] as IdentTok).v);
      if (idx >= 0) {
        const arg = args[idx]!;
        // All our macro params are `:literal` — a single string literal token.
        if (arg.length !== 1 || arg[0]!.k !== "str") {
          throw new Error(
            `macro arg for $${params[idx]} is not a single literal`,
          );
        }
        out.push(arg[0]!);
        i++;
        continue;
      }
    }
    if (t.k === "group") {
      out.push({
        k: "group",
        open: t.open,
        inner: substitute(t.inner, params, args),
      });
      continue;
    }
    out.push(t);
  }
  return out;
}

/** Parse `ident: expr, ...` fields inside a struct/group body. */
function parseStructFields(inner: Tok[]): Map<string, Tok[]> {
  const fields = new Map<string, Tok[]>();
  let i = 0;
  while (i < inner.length) {
    const t = inner[i]!;
    // skip attributes: # [ ... ]
    if (isPunct(t, "#") && inner[i + 1]?.k === "group") {
      i += 2;
      continue;
    }
    if (t.k !== "ident")
      throw new Error(`expected field name, got ${describe([t])}`);
    const name = t.v;
    i++;
    if (!isPunct(inner[i], ":"))
      throw new Error(`expected ':' after field ${name}`);
    i++;
    const expr: Tok[] = [];
    while (i < inner.length && !isPunct(inner[i], ",")) {
      expr.push(inner[i]!);
      i++;
    }
    if (isPunct(inner[i], ",")) i++;
    fields.set(name, expr);
  }
  return fields;
}

// ---------------------------------------------------------------------------
// Static lookup (recursive — OLD_PATTERNS lives inside `mod tests`)
// ---------------------------------------------------------------------------

/** Find `NAME: Type = value ;` and return the value tokens (up to the `;`). */
function findStatic(toks: Tok[], name: string): Tok[] | null {
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.k === "group") {
      const found = findStatic(t.inner, name);
      if (found) return found;
      continue;
    }
    if (!isIdent(t, name)) continue;
    // must be a `name:` declaration (not `name.` / `name(` usage)
    if (!isPunct(toks[i + 1], ":")) continue;
    // scan forward for `=` — but stop if we hit `;` or a group first (shouldn't happen for types)
    let j = i + 2;
    while (j < toks.length && !isPunct(toks[j], "=") && !isPunct(toks[j], ";"))
      j++;
    if (j >= toks.length || !isPunct(toks[j], "=")) continue;
    j++;
    const val: Tok[] = [];
    while (j < toks.length && !isPunct(toks[j], ";")) {
      val.push(toks[j]!);
      j++;
    }
    return val;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Regex source analysis
// ---------------------------------------------------------------------------

/**
 * Locate the `(?<secret>...)` capture group. Returns its 1-based regex group
 * index (group 0 is the whole match). Throws if absent.
 */
function secretGroupIndex(rustRegex: string): number {
  let groups = 0;
  let i = 0;
  const n = rustRegex.length;
  while (i < n) {
    const c = rustRegex[i]!;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "[") {
      i++;
      if (rustRegex[i] === "^") i++;
      if (rustRegex[i] === "]") i++;
      while (i < n && rustRegex[i] !== "]") {
        if (rustRegex[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (c === "(") {
      if (
        rustRegex.startsWith("(?:", i) ||
        rustRegex.startsWith("(?=", i) ||
        rustRegex.startsWith("(?!", i)
      ) {
        i += 3;
        continue;
      }
      if (rustRegex.startsWith("(?<", i)) {
        const after = rustRegex[i + 3];
        if (after === "=" || after === "!")
          throw new Error("lookbehind in pattern");
        const nameEnd = rustRegex.indexOf(">", i + 3);
        const name = rustRegex.slice(i + 3, nameEnd);
        groups++;
        if (name === "secret") return groups;
        i = nameEnd + 1;
        continue;
      }
      if (rustRegex.startsWith("(?P<", i)) {
        const nameEnd = rustRegex.indexOf(">", i + 4);
        const name = rustRegex.slice(i + 4, nameEnd);
        groups++;
        if (name === "secret") return groups;
        i = nameEnd + 1;
        continue;
      }
      if (rustRegex[i + 1] === "?") {
        // flag group `(?flags:...)` or flag set `(?flags)` — non-capturing;
        // scan to the ':' or ')' and keep scanning the contents.
        let j = i + 2;
        while (j < n && rustRegex[j] !== ":" && rustRegex[j] !== ")") j++;
        i = j;
        continue;
      }
      groups++;
      i++;
      continue;
    }
    i++;
  }
  throw new Error("pattern has no (?<secret>...) group");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

interface RawPattern {
  name: string;
  rustRegex: string;
  prefilter: string | null;
  literals: LiteralsVal;
  tests: TestVal[];
}

function extractPatterns(
  ctx: EvalContext,
  file: string,
  staticName: string,
): RawPattern[] {
  const toks = tokenizeAll(readFileSync(file, "utf8"));
  const val = findStatic(toks, staticName);
  if (!val) throw new Error(`static ${staticName} not found in ${file}`);
  let rest = val;
  if (isPunct(rest[0], "&")) rest = rest.slice(1);
  if (rest.length !== 1 || rest[0]!.k !== "group" || rest[0]!.open !== "[") {
    throw new Error(`${staticName}: expected &[...]`);
  }
  const elements = splitCommas(rest[0]!.inner);
  const patterns: RawPattern[] = [];
  for (const el of elements) {
    const structGroup = el.find((t) => t.k === "group" && t.open === "{");
    if (!structGroup)
      throw new Error(
        `${staticName}: element is not a Pattern struct: ${describe(el)}`,
      );
    const fields = parseStructFields(structGroup.inner);
    const name = ctx.eval(fields.get("name") ?? []);
    const rustRegex = ctx.eval(fields.get("regex") ?? []);
    const prefilterRaw = ctx.eval(fields.get("prefilter") ?? []);
    const literals = ctx.eval(fields.get("literals") ?? []);
    const testsRaw = ctx.eval(fields.get("tests") ?? []);
    if (typeof name !== "string" || typeof rustRegex !== "string") {
      throw new Error(`${staticName}: name/regex did not evaluate to strings`);
    }
    if (prefilterRaw !== null && typeof prefilterRaw !== "string") {
      throw new Error(`${name}: prefilter is not a string`);
    }
    if (
      typeof literals !== "object" ||
      literals === null ||
      !("kind" in literals)
    ) {
      throw new Error(`${name}: literals did not evaluate`);
    }
    if (!Array.isArray(testsRaw))
      throw new Error(`${name}: tests is not an array`);
    const prefilter = typeof prefilterRaw === "string" ? prefilterRaw : null;
    const tests = (testsRaw as TestVal[]).map((t) => ({
      input: t.input,
      redacted: t.redacted,
    }));
    patterns.push({
      name,
      rustRegex,
      prefilter,
      literals: literals as LiteralsVal,
      tests,
    });
  }
  return patterns;
}

function main() {
  const ctx = new EvalContext(
    [
      join(VENDOR, "secrets.rs"),
      join(VENDOR, "secrets", "structural.rs"),
      join(VENDOR, "secrets", "vendors.rs"),
    ].map((f) => readFileSync(f, "utf8")),
  );

  const tables: {
    file: string;
    name: string;
    history: boolean;
    spare: string;
  }[] = [
    {
      file: join(VENDOR, "secrets.rs"),
      name: "SECRET_PATTERNS",
      history: true,
      spare: "nothing",
    },
    {
      file: join(VENDOR, "secrets", "vendors.rs"),
      name: "VENDOR_PATTERNS",
      history: true,
      spare: "nothing",
    },
    {
      file: join(VENDOR, "secrets", "structural.rs"),
      name: "STRUCTURAL_PATTERNS",
      history: false,
      spare: "placeholders",
    },
    {
      file: join(VENDOR, "secrets", "structural.rs"),
      name: "NAMED_PATTERNS",
      history: false,
      spare: "words",
    },
  ];

  const all: { table: string; patterns: RawPattern[] }[] = [];
  for (const t of tables) {
    const pats = extractPatterns(ctx, t.file, t.name);
    console.log(`${t.name}: ${pats.length} patterns`);
    all.push({ table: t.name, patterns: pats });
  }

  // Sanity: every pattern must name a (?<secret>...) group.
  for (const { patterns } of all) {
    for (const p of patterns) {
      secretGroupIndex(p.rustRegex);
    }
  }

  // FROZEN_HISTORY_PATTERNS: OLD_PATTERNS const in secrets.rs tests — plain &str array.
  const secretsToks = tokenizeAll(
    readFileSync(join(VENDOR, "secrets.rs"), "utf8"),
  );
  const oldVal = findStatic(secretsToks, "OLD_PATTERNS");
  let frozen: string[] = [];
  if (oldVal) {
    let rest = oldVal;
    if (isPunct(rest[0], "&")) rest = rest.slice(1);
    if (rest.length !== 1 || rest[0]!.k !== "group" || rest[0]!.open !== "[") {
      throw new Error("OLD_PATTERNS: expected &[...]");
    }
    frozen = splitCommas(rest[0]!.inner).map((el) => {
      if (el.length !== 1 || el[0]!.k !== "str")
        throw new Error("OLD_PATTERNS entry not a string");
      return (el[0] as StrTok).v;
    });
  }
  console.log(`OLD_PATTERNS: ${frozen.length} frozen patterns`);

  const lines: string[] = [];
  lines.push(`// GENERATED FILE — do not edit by hand.`);
  lines.push(`//`);
  lines.push(
    `// Source: vendor/atuin/v18.30.0/crates/atuin-common/src/secrets*.rs`,
  );
  lines.push(
    `// Upstream: atuinsh/atuin @ v18.30.0 (eff017fa79ae484acadacd3ef9ce9875432e4f97)`,
  );
  lines.push(
    `// Regenerate: pnpm nx run pi-completion-atuin:generate-detectors`,
  );
  lines.push(``);
  lines.push(
    `export type DetectorLiteralsKind = "exact" | "asciiCaseInsensitive" | "none";`,
  );
  lines.push(
    `export type DetectorSpare = "nothing" | "placeholders" | "words";`,
  );
  lines.push(``);
  lines.push(`export interface DetectorLiterals {`);
  lines.push(`  kind: DetectorLiteralsKind;`);
  lines.push(`  needles: string[];`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export interface DetectorTest {`);
  lines.push(`  input: string;`);
  lines.push(`  redacted: string;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export interface DetectorPattern {`);
  lines.push(`  name: string;`);
  lines.push(
    `  /** Rust \`regex\`-crate source; compile via shared/secrets/regex.ts. */`,
  );
  lines.push(`  rustRegex: string;`);
  lines.push(
    `  /** Optional regex that must match for contains_secret (upstream prefilter). */`,
  );
  lines.push(`  prefilter: string | null;`);
  lines.push(`  literals: DetectorLiterals;`);
  lines.push(
    `  /** Participates in contains_secret / the secrets history filter. */`,
  );
  lines.push(`  history: boolean;`);
  lines.push(
    `  /** Which captured values are kept rather than redacted (structural patterns). */`,
  );
  lines.push(`  spare: DetectorSpare;`);
  lines.push(
    `  /** 1-based index of the (?<secret>...) capture group (0 is the whole match). */`,
  );
  lines.push(`  secretGroup: number;`);
  lines.push(`  tests: DetectorTest[];`);
  lines.push(`}`);
  lines.push(``);

  const emitTable = (
    constName: string,
    tableName: string,
    history: boolean,
    spare: string,
  ) => {
    const entry = all.find((a) => a.table === tableName)!;
    lines.push(`export const ${constName}: DetectorPattern[] = [`);
    for (const p of entry.patterns) {
      lines.push(`  {`);
      lines.push(`    name: ${JSON.stringify(p.name)},`);
      lines.push(`    rustRegex: ${JSON.stringify(p.rustRegex)},`);
      lines.push(
        `    prefilter: ${p.prefilter === null ? "null" : JSON.stringify(p.prefilter)},`,
      );
      lines.push(
        `    literals: { kind: ${JSON.stringify(p.literals.kind)}, needles: ${JSON.stringify(p.literals.needles)} },`,
      );
      lines.push(`    history: ${history},`);
      lines.push(`    spare: ${JSON.stringify(spare)},`);
      lines.push(`    secretGroup: ${secretGroupIndex(p.rustRegex)},`);
      lines.push(`    tests: [`);
      for (const t of p.tests) {
        lines.push(
          `      { input: ${JSON.stringify(t.input)}, redacted: ${JSON.stringify(t.redacted)} },`,
        );
      }
      lines.push(`    ],`);
      lines.push(`  },`);
    }
    lines.push(`];`);
    lines.push(``);
  };

  emitTable("SECRET_PATTERNS", "SECRET_PATTERNS", true, "nothing");
  emitTable("VENDOR_PATTERNS", "VENDOR_PATTERNS", true, "nothing");
  emitTable(
    "STRUCTURAL_PATTERNS",
    "STRUCTURAL_PATTERNS",
    false,
    "placeholders",
  );
  emitTable("NAMED_PATTERNS", "NAMED_PATTERNS", false, "words");

  lines.push(
    `/** The pre-redesign detector set, frozen for the contains_secret parity test. */`,
  );
  lines.push(
    `export const FROZEN_HISTORY_PATTERNS: string[] = ${JSON.stringify(frozen)};`,
  );
  lines.push(``);

  writeFileSync(OUT, lines.join("\n"));
  console.log(`wrote ${OUT}`);
}

main();
