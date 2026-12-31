/**
 * A strict JSON parser that preserves integer precision.
 *
 * `JSON.parse` collapses every number to an IEEE-754 double, which silently
 * rounds u64 fields — record `timestamp` (unix nanoseconds, ~1.8e18) exceeds
 * 2^53, so a double parse would corrupt every downloaded record's timestamp
 * by hundreds of nanoseconds. Upstream `serde_json` keeps u64 fields exact;
 * this parser does the same by returning `bigint` for integer literals that
 * do not fit a safe integer.
 *
 * The grammar is strict JSON: duplicate object keys and trailing content are
 * rejected, matching serde's behavior closely enough for the sync wire.
 */

export type JsonValue =
  | null
  | boolean
  | number
  | bigint
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export class SyncJsonError extends Error {
  constructor(message: string, position: number) {
    super(`${message} at JSON offset ${position}`);
    this.name = "SyncJsonError";
  }
}

class Parser {
  private pos = 0;

  constructor(private readonly text: string) {}

  parseValue(): JsonValue {
    this.skipWhitespace();
    const ch = this.peek();
    switch (ch) {
      case "{":
        return this.parseObject();
      case "[":
        return this.parseArray();
      case '"':
        return this.parseString();
      case "t":
        return this.parseLiteral("true", true);
      case "f":
        return this.parseLiteral("false", false);
      case "n":
        return this.parseLiteral("null", null);
      default:
        if (ch === "-" || (ch !== undefined && ch >= "0" && ch <= "9")) {
          return this.parseNumber();
        }
        throw new SyncJsonError(
          `unexpected character ${JSON.stringify(ch)}`,
          this.pos,
        );
    }
  }

  private peek(): string | undefined {
    return this.text[this.pos];
  }

  private skipWhitespace(): void {
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        this.pos += 1;
      } else {
        return;
      }
    }
  }

  private expect(literal: string): void {
    if (!this.text.startsWith(literal, this.pos)) {
      throw new SyncJsonError(`expected ${JSON.stringify(literal)}`, this.pos);
    }
    this.pos += literal.length;
  }

  private parseLiteral<T extends JsonValue>(literal: string, value: T): T {
    this.expect(literal);
    // A literal must be followed by a structural character, not more name chars.
    const next = this.peek();
    if (next !== undefined && !",}] \t\n\r".includes(next)) {
      throw new SyncJsonError(
        `invalid literal ${JSON.stringify(literal)}`,
        this.pos,
      );
    }
    return value;
  }

  private parseObject(): { [key: string]: JsonValue } {
    this.pos += 1; // '{'
    const obj: { [key: string]: JsonValue } = {};
    this.skipWhitespace();
    if (this.peek() === "}") {
      this.pos += 1;
      return obj;
    }
    for (;;) {
      this.skipWhitespace();
      if (this.peek() !== '"') {
        throw new SyncJsonError("expected object key", this.pos);
      }
      const key = this.parseString();
      if (Object.hasOwn(obj, key)) {
        throw new SyncJsonError(
          `duplicate object key ${JSON.stringify(key)}`,
          this.pos,
        );
      }
      this.skipWhitespace();
      if (this.peek() !== ":") {
        throw new SyncJsonError("expected ':'", this.pos);
      }
      this.pos += 1;
      obj[key] = this.parseValue();
      this.skipWhitespace();
      const ch = this.peek();
      if (ch === ",") {
        this.pos += 1;
        continue;
      }
      if (ch === "}") {
        this.pos += 1;
        return obj;
      }
      throw new SyncJsonError("expected ',' or '}'", this.pos);
    }
  }

  private parseArray(): JsonValue[] {
    this.pos += 1; // '['
    const arr: JsonValue[] = [];
    this.skipWhitespace();
    if (this.peek() === "]") {
      this.pos += 1;
      return arr;
    }
    for (;;) {
      arr.push(this.parseValue());
      this.skipWhitespace();
      const ch = this.peek();
      if (ch === ",") {
        this.pos += 1;
        continue;
      }
      if (ch === "]") {
        this.pos += 1;
        return arr;
      }
      throw new SyncJsonError("expected ',' or ']'", this.pos);
    }
  }

  private parseString(): string {
    this.pos += 1; // '"'
    let out = "";
    for (;;) {
      if (this.pos >= this.text.length) {
        throw new SyncJsonError("unterminated string", this.pos);
      }
      const ch = this.text.charAt(this.pos);
      if (ch === '"') {
        this.pos += 1;
        return out;
      }
      if (ch === "\\") {
        this.pos += 1;
        const esc = this.text[this.pos];
        this.pos += 1;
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
          case "f":
            out += "\f";
            break;
          case "n":
            out += "\n";
            break;
          case "r":
            out += "\r";
            break;
          case "t":
            out += "\t";
            break;
          case "u": {
            const unit = this.parseHex4();
            if (unit >= 0xd800 && unit <= 0xdbff) {
              // High surrogate: must be followed by a \uDC00-\uDFFF escape.
              if (
                this.text[this.pos] === "\\" &&
                this.text[this.pos + 1] === "u"
              ) {
                const save = this.pos;
                this.pos += 2;
                const low = this.parseHex4();
                if (low >= 0xdc00 && low <= 0xdfff) {
                  out += String.fromCharCode(
                    0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00),
                  );
                  break;
                }
                this.pos = save;
              }
              throw new SyncJsonError("lone high surrogate", this.pos);
            }
            if (unit >= 0xdc00 && unit <= 0xdfff) {
              throw new SyncJsonError("lone low surrogate", this.pos);
            }
            out += String.fromCharCode(unit);
            break;
          }
          default:
            throw new SyncJsonError(`invalid escape \\${esc}`, this.pos);
        }
        continue;
      }
      const code = ch.codePointAt(0);
      if (code === undefined || code < 0x20) {
        throw new SyncJsonError("unescaped control character", this.pos);
      }
      // Advance by UTF-16 code units, not code points.
      out += ch;
      this.pos += 1;
    }
  }

  private parseHex4(): number {
    const start = this.pos;
    let value = 0;
    for (let i = 0; i < 4; i++) {
      const ch = this.text[this.pos];
      const digit =
        ch !== undefined && ch >= "0" && ch <= "9"
          ? ch.charCodeAt(0) - 48
          : ch !== undefined && ch >= "a" && ch <= "f"
            ? ch.charCodeAt(0) - 87
            : ch !== undefined && ch >= "A" && ch <= "F"
              ? ch.charCodeAt(0) - 55
              : -1;
      if (digit < 0) {
        throw new SyncJsonError("invalid \\u escape", start);
      }
      value = value * 16 + digit;
      this.pos += 1;
    }
    return value;
  }

  private parseNumber(): number | bigint {
    const start = this.pos;
    if (this.peek() === "-") this.pos += 1;
    const intStart = this.pos;
    while (this.pos < this.text.length) {
      const ch = this.text.charAt(this.pos);
      if (ch >= "0" && ch <= "9") this.pos += 1;
      else break;
    }
    const intPart = this.text.slice(intStart, this.pos);
    // JSON forbids leading zeros ("01", "-01").
    if (
      (intPart.length > 1 && intPart.startsWith("0")) ||
      intPart.length === 0
    ) {
      throw new SyncJsonError("invalid number", start);
    }
    let isFloat = false;
    if (this.peek() === ".") {
      isFloat = true;
      this.pos += 1;
      const fracStart = this.pos;
      while (this.pos < this.text.length) {
        const ch = this.text.charAt(this.pos);
        if (ch >= "0" && ch <= "9") this.pos += 1;
        else break;
      }
      if (this.pos === fracStart) {
        throw new SyncJsonError("invalid number", start);
      }
    }
    if (this.peek() === "e" || this.peek() === "E") {
      isFloat = true;
      this.pos += 1;
      const sign = this.peek();
      if (sign === "+" || sign === "-") this.pos += 1;
      const expStart = this.pos;
      while (this.pos < this.text.length) {
        const ch = this.text.charAt(this.pos);
        if (ch >= "0" && ch <= "9") this.pos += 1;
        else break;
      }
      if (this.pos === expStart) {
        throw new SyncJsonError("invalid number", start);
      }
    }
    const literal = this.text.slice(start, this.pos);
    if (!isFloat) {
      // Exact integer: keep it as bigint when it exceeds the safe range so
      // u64 fields (timestamp, idx) survive the round trip.
      const big = BigInt(literal);
      if (
        big >= BigInt(Number.MIN_SAFE_INTEGER) &&
        big <= BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        return Number(big);
      }
      return big;
    }
    const value = Number(literal);
    if (Number.isNaN(value)) {
      throw new SyncJsonError("invalid number", start);
    }
    return value;
  }

  /** Consume trailing whitespace and require end of input. */
  expectEnd(): void {
    this.skipWhitespace();
    if (this.pos !== this.text.length) {
      throw new SyncJsonError("trailing characters", this.pos);
    }
  }
}

/** Parse `text` as strict JSON, preserving u64-range integers as `bigint`. */
export function parseJsonExact(text: string): JsonValue {
  const parser = new Parser(text);
  const value = parser.parseValue();
  parser.expectEnd();
  return value;
}

/** Serialize a parsed {@link JsonValue} back to JSON text. */
export function jsonValueToString(value: JsonValue): string {
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
      return Number.isFinite(value) ? String(value) : "null";
    case "bigint":
      return value.toString(10);
    case "boolean":
      return value ? "true" : "false";
    case "object":
      if (value === null) return "null";
      if (Array.isArray(value)) {
        return `[${value.map(jsonValueToString).join(",")}]`;
      }
      return `{${Object.entries(value)
        .map(([k, v]) => `${JSON.stringify(k)}:${jsonValueToString(v)}`)
        .join(",")}}`;
    default:
      return "null";
  }
}
