import { describe, expect, it } from "vitest";

import { RmpWriter } from "../rmp";
import {
  AUTHOR_KIND_AGENT,
  AUTHOR_KIND_USER,
  decodeHistoryEntry,
  decodeHistoryRecord,
  encodeHistoryRecordV2,
  HISTORY_RECORD_TAG,
  HISTORY_RECORD_VERSION,
  serializeHistoryCreateRecord,
  serializeHistoryDeleteRecord,
  type HistoryRecordFields,
} from "./record";

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(" ");
}

/** Minimal msgpack reader for structural assertions in tests. */
class Reader {
  pos = 0;
  constructor(private readonly bytes: Uint8Array) {}
  byte(): number {
    const b = this.bytes[this.pos];
    if (b === undefined) throw new Error("eof");
    this.pos += 1;
    return b;
  }
  take(n: number): Uint8Array {
    const out = this.bytes.slice(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  u16be(): number {
    return (this.byte() << 8) | this.byte();
  }
  /** Strict write_u16: marker 0xcd + two big-endian bytes. */
  u16Strict(): number {
    if (this.byte() !== 0xcd) throw new Error("expected u16 marker");
    return this.u16be();
  }
  /** Strict write_u64: marker 0xcf + eight big-endian bytes. */
  u64Strict(): bigint {
    if (this.byte() !== 0xcf) throw new Error("expected u64 marker");
    return this.u64be();
  }
  u32be(): number {
    return (
      ((this.byte() << 24) |
        (this.byte() << 16) |
        (this.byte() << 8) |
        this.byte()) >>>
      0
    );
  }
  u64be(): bigint {
    let v = 0n;
    for (let i = 0; i < 8; i += 1) v = (v << 8n) | BigInt(this.byte());
    return v;
  }
  i64be(): bigint {
    let v = 0n;
    for (let i = 0; i < 8; i += 1) v = (v << 8n) | BigInt(this.byte());
    return BigInt.asIntN(64, v);
  }
  i32be(): number {
    const v = this.u32be();
    return v >= 0x80000000 ? v - 0x100000000 : v;
  }
  i16be(): number {
    const v = this.u16be();
    return v >= 0x8000 ? v - 0x10000 : v;
  }
  str(): string {
    const marker = this.byte();
    let len: number;
    if (marker >= 0xa0 && marker <= 0xbf) len = marker & 0x1f;
    else if (marker === 0xd9) len = this.byte();
    else if (marker === 0xda) len = this.u16be();
    else if (marker === 0xdb) len = this.u32be();
    else throw new Error(`not a str marker: ${marker.toString(16)}`);
    return new TextDecoder().decode(this.take(len));
  }
  bin(): Uint8Array {
    const marker = this.byte();
    let len: number;
    if (marker === 0xc4) len = this.byte();
    else if (marker === 0xc5) len = this.u16be();
    else if (marker === 0xc6) len = this.u32be();
    else throw new Error(`not a bin marker: ${marker.toString(16)}`);
    return this.take(len);
  }
  /** Read a msgpack int (fixint/u8/u16/u32/u64/i8/i16/i32/i64/fixneg). */
  int(): bigint {
    const marker = this.byte();
    if (marker <= 0x7f) return BigInt(marker);
    if (marker >= 0xe0) return BigInt(marker - 0x100); // fixneg
    switch (marker) {
      case 0xcc:
        return BigInt(this.byte());
      case 0xcd:
        return BigInt(this.u16be());
      case 0xce:
        return BigInt(this.u32be());
      case 0xcf:
        return this.u64be();
      case 0xd0: {
        const v = this.byte();
        return BigInt(v >= 0x80 ? v - 0x100 : v);
      }
      case 0xd1:
        return BigInt(this.i16be());
      case 0xd2:
        return BigInt(this.i32be());
      case 0xd3:
        return this.i64be();
      default:
        throw new Error(`not an int marker: ${marker.toString(16)}`);
    }
  }
  nil(): void {
    if (this.byte() !== 0xc0) throw new Error("expected nil");
  }
  /** Strict write_u8: marker 0xcc + one byte. */
  u8Strict(): number {
    if (this.byte() !== 0xcc) throw new Error("expected u8 marker");
    return this.byte();
  }
  optionalStr(): string | undefined {
    // Peek: nil is 0xc0.
    if (this.bytes[this.pos] === 0xc0) {
      this.pos += 1;
      return undefined;
    }
    return this.str();
  }
  optionalU64(): bigint | undefined {
    if (this.bytes[this.pos] === 0xc0) {
      this.pos += 1;
      return undefined;
    }
    return this.u64Strict();
  }
  optionalUint8(): number | undefined {
    if (this.bytes[this.pos] === 0xc0) {
      this.pos += 1;
      return undefined;
    }
    const marker = this.byte();
    if (marker <= 0x7f) return marker;
    if (marker === 0xcc) return this.byte();
    throw new Error(`unexpected author_kind marker ${marker.toString(16)}`);
  }
}

const FIELDS: HistoryRecordFields = {
  id: "0123456789abcdef0123456789abcdef",
  timestampNs: 1_700_000_000_000_000_000n,
  durationNs: 1_234_567n,
  exit: 0,
  command: "ls -la",
  cwd: "/work/project",
  session: "018deb6e8287781f9973ef40e0fde76b",
  cmdOrigin: "myhost:alice",
  author: "alice",
  intent: undefined,
  deletedAtNs: undefined,
  shell: "bash",
  authorKind: AUTHOR_KIND_USER,
};

describe("encodeHistoryRecordV2", () => {
  it("encodes the V2 header: strict u16(2) + fixarray(13)", () => {
    const bytes = encodeHistoryRecordV2(FIELDS);
    expect([bytes[0], bytes[1], bytes[2], bytes[3]]).toEqual([
      0xcd, 0x00, 0x02, 0x9d,
    ]);
  });

  it("decodes to the exact field sequence", () => {
    const r = new Reader(encodeHistoryRecordV2(FIELDS));
    expect(r.u16Strict()).toBe(2);
    // arrayLen(13) -> fixarray marker 0x90|13 = 0x9d
    expect(r.byte()).toBe(0x9d);
    expect(r.str()).toBe(FIELDS.id);
    expect(r.u64Strict()).toBe(FIELDS.timestampNs);
    // duration 1234567 -> sint u32 marker path
    expect(r.int()).toBe(FIELDS.durationNs);
    expect(r.int()).toBe(0n);
    expect(r.str()).toBe("ls -la");
    expect(r.str()).toBe("/work/project");
    expect(r.str()).toBe(FIELDS.session);
    expect(r.str()).toBe("myhost:alice");
    expect(r.optionalU64()).toBeUndefined(); // deleted_at nil
    expect(r.str()).toBe("alice"); // author always present
    expect(r.optionalStr()).toBeUndefined(); // intent nil
    expect(r.optionalStr()).toBe("bash"); // shell
    expect(r.optionalUint8()).toBe(AUTHOR_KIND_USER); // author_kind
    expect(r.pos).toBe(r["bytes"].length);
  });

  it("writes negative exit/duration via signed markers", () => {
    const r = new Reader(
      encodeHistoryRecordV2({ ...FIELDS, exit: -1, durationNs: -5n }),
    );
    r.u16Strict();
    r.byte();
    r.str();
    r.u64Strict();
    expect(r.int()).toBe(-5n);
    expect(r.int()).toBe(-1n);
  });

  it("supports agent author_kind and optional fields", () => {
    const r = new Reader(
      encodeHistoryRecordV2({
        ...FIELDS,
        authorKind: AUTHOR_KIND_AGENT,
        intent: "fix the bug",
        deletedAtNs: 42n,
      }),
    );
    r.u16Strict();
    r.byte();
    r.str();
    r.u64Strict();
    r.int();
    r.int();
    r.str();
    r.str();
    r.str();
    r.str();
    expect(r.optionalU64()).toBe(42n);
    r.str();
    expect(r.optionalStr()).toBe("fix the bug");
    expect(r.optionalStr()).toBe("bash");
    expect(r.optionalUint8()).toBe(AUTHOR_KIND_AGENT);
  });
});

describe("serializeHistoryCreateRecord", () => {
  it("prefixes strict u8(0) + bin wrapper around the V2 payload", () => {
    const bytes = serializeHistoryCreateRecord(FIELDS);
    // write_u8(0) strict -> cc 00; then write_bin -> c4/c5 + len + payload
    expect([bytes[0], bytes[1]]).toEqual([0xcc, 0x00]);
    const r = new Reader(bytes);
    expect(r.u8Strict()).toBe(0);
    const inner = r.bin();
    expect([...inner]).toEqual([...encodeHistoryRecordV2(FIELDS)]);
    expect(r.pos).toBe(r["bytes"].length);
  });
});

describe("serializeHistoryDeleteRecord", () => {
  it("encodes strict u8(1) + str(simple history id)", () => {
    const bytes = serializeHistoryDeleteRecord(FIELDS.id);
    const r = new Reader(bytes);
    expect(r.u8Strict()).toBe(1);
    expect(r.str()).toBe(FIELDS.id);
    expect(r.pos).toBe(r["bytes"].length);
  });
});

describe("decodeHistoryRecord", () => {
  it("round-trips a V2 create record", () => {
    const decoded = decodeHistoryRecord(
      serializeHistoryCreateRecord(FIELDS),
      "v2",
    );
    expect(decoded.kind).toBe("create");
    if (decoded.kind !== "create") return;
    expect(decoded.entry.id).toBe(FIELDS.id);
    expect(decoded.entry.command).toBe("ls -la");
    expect(decoded.entry.timestampNs).toBe(FIELDS.timestampNs);
    expect(decoded.entry.durationNs).toBe(FIELDS.durationNs);
    expect(decoded.entry.author).toBe("alice");
    expect(decoded.entry.shell).toBe("bash");
    expect(decoded.entry.authorKind).toBe(AUTHOR_KIND_USER);
  });

  it("round-trips a delete record", () => {
    const decoded = decodeHistoryRecord(
      serializeHistoryDeleteRecord(FIELDS.id),
      "v2",
    );
    expect(decoded).toEqual({ kind: "delete", historyId: FIELDS.id });
  });

  it("rejects unknown record kinds and malformed ids", () => {
    expect(() =>
      decodeHistoryRecord(new Uint8Array([0xcc, 0x07]), "v2"),
    ).toThrow(/unknown HistoryRecord type/);
    const badId = new RmpWriter().u8(1).str("not-a-uuid").toBytes();
    expect(() => decodeHistoryRecord(badId, "v2")).toThrow(/not a UUID/);
  });
});

describe("decodeHistoryEntry — version field rules", () => {
  /** Build a raw history payload (no record-kind wrapper). */
  function payload(
    version: number,
    fields: number,
    write: (w: RmpWriter) => void,
  ): Uint8Array {
    const w = new RmpWriter();
    w.u16(version);
    w.arrayLen(fields);
    write(w);
    return w.toBytes();
  }

  const base = (w: RmpWriter, extra?: (w: RmpWriter) => void) => {
    w.str(FIELDS.id);
    w.u64(FIELDS.timestampNs);
    w.sint(FIELDS.durationNs);
    w.sint(BigInt(FIELDS.exit));
    w.str(FIELDS.command);
    w.str(FIELDS.cwd);
    w.str(FIELDS.session);
    w.str(FIELDS.cmdOrigin);
    w.nil(); // deleted_at
    extra?.(w);
  };

  it("accepts v0 with exactly 9 fields and no author", () => {
    const bytes = payload(0, 9, (w) => base(w));
    const entry = decodeHistoryEntry(bytes, "v0");
    expect(entry.id).toBe(FIELDS.id);
    // author falls back to the cmd_origin user.
    expect(entry.author).toBe("alice");
    expect(entry.authorKind).toBeUndefined();
  });

  it("accepts v1 with 10-11 fields (author, optional intent)", () => {
    const ten = payload(1, 10, (w) => base(w, (w2) => w2.str("alice")));
    expect(decodeHistoryEntry(ten, "v1").author).toBe("alice");
    const eleven = payload(1, 11, (w) =>
      base(w, (w2) => {
        w2.str("alice");
        w2.str("fix bug");
      }),
    );
    const entry = decodeHistoryEntry(eleven, "v1");
    expect(entry.intent).toBe("fix bug");
  });

  it("rejects wrong field counts per version", () => {
    const v0ten = payload(0, 10, (w) => base(w, (w2) => w2.str("alice")));
    expect(() => decodeHistoryEntry(v0ten, "v0")).toThrow(/field count/);
    const v1nine = payload(1, 9, (w) => base(w));
    expect(() => decodeHistoryEntry(v1nine, "v1")).toThrow(/field count/);
  });

  it("rejects a version marker mismatch", () => {
    const bytes = payload(2, 13, (w) => {
      base(w, (w2) => {
        w2.str("alice");
        w2.nil();
        w2.nil();
        w2.uint8(AUTHOR_KIND_USER);
      });
    });
    expect(() => decodeHistoryEntry(bytes, "v1")).toThrow(/version mismatch/);
  });

  it("decodes v2 author_kind only for values 1|2", () => {
    const bytes = payload(2, 13, (w) => {
      base(w, (w2) => {
        w2.str("alice");
        w2.str("intent-x");
        w2.str("zsh");
        w2.uint8(AUTHOR_KIND_AGENT);
      });
    });
    const entry = decodeHistoryEntry(bytes, "v2");
    expect(entry.authorKind).toBe(AUTHOR_KIND_AGENT);
    expect(entry.shell).toBe("zsh");
    expect(entry.intent).toBe("intent-x");
  });
});
