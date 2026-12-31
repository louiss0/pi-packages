import { describe, expect, it } from "vitest";

import { RmpReader, RmpReadError, RmpWriter } from "./rmp";

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(" ");
}

describe("RmpWriter strict-width integers", () => {
  it("u8 always emits marker + byte even for small values", () => {
    // rmp write_u8 is strict: 0 -> 0xcc 0x00, not a fixint.
    expect(hex(new RmpWriter().u8(0).toBytes())).toBe("cc 00");
    expect(hex(new RmpWriter().u8(1).toBytes())).toBe("cc 01");
    expect(hex(new RmpWriter().u8(255).toBytes())).toBe("cc ff");
  });

  it("u16/u32/u64 emit big-endian fixed width", () => {
    expect(hex(new RmpWriter().u16(2).toBytes())).toBe("cd 00 02");
    expect(hex(new RmpWriter().u32(0x01020304).toBytes())).toBe(
      "ce 01 02 03 04",
    );
    expect(hex(new RmpWriter().u64(0x0102030405060708n).toBytes())).toBe(
      "cf 01 02 03 04 05 06 07 08",
    );
  });

  it("rejects out-of-range values", () => {
    expect(() => new RmpWriter().u8(256)).toThrow(RangeError);
    expect(() => new RmpWriter().u16(65536)).toThrow(RangeError);
    expect(() => new RmpWriter().u64(-1n)).toThrow(RangeError);
    expect(() => new RmpWriter().u64(1n << 64n)).toThrow(RangeError);
  });
});

describe("RmpWriter.sint — rmp write_sint semantics", () => {
  it("uses fixneg for -32..-1", () => {
    expect(hex(new RmpWriter().sint(-1n).toBytes())).toBe("ff");
    expect(hex(new RmpWriter().sint(-32n).toBytes())).toBe("e0");
    expect(hex(new RmpWriter().sint(-5n).toBytes())).toBe("fb");
  });

  it("uses signed markers for negatives below fixneg", () => {
    expect(hex(new RmpWriter().sint(-33n).toBytes())).toBe("d0 df");
    expect(hex(new RmpWriter().sint(-128n).toBytes())).toBe("d0 80");
    expect(hex(new RmpWriter().sint(-129n).toBytes())).toBe("d1 ff 7f");
    expect(hex(new RmpWriter().sint(-32768n).toBytes())).toBe("d1 80 00");
    expect(hex(new RmpWriter().sint(-32769n).toBytes())).toBe("d2 ff ff 7f ff");
    expect(hex(new RmpWriter().sint(-2147483648n).toBytes())).toBe(
      "d2 80 00 00 00",
    );
    expect(hex(new RmpWriter().sint(-2147483649n).toBytes())).toBe(
      "d3 ff ff ff ff 7f ff ff ff",
    );
  });

  it("uses fixpos/u8/u16/u32/u64 for non-negatives", () => {
    expect(hex(new RmpWriter().sint(0n).toBytes())).toBe("00");
    expect(hex(new RmpWriter().sint(127n).toBytes())).toBe("7f");
    expect(hex(new RmpWriter().sint(128n).toBytes())).toBe("cc 80");
    expect(hex(new RmpWriter().sint(255n).toBytes())).toBe("cc ff");
    expect(hex(new RmpWriter().sint(256n).toBytes())).toBe("cd 01 00");
    expect(hex(new RmpWriter().sint(65535n).toBytes())).toBe("cd ff ff");
    expect(hex(new RmpWriter().sint(65536n).toBytes())).toBe("ce 00 01 00 00");
    expect(hex(new RmpWriter().sint(4294967295n).toBytes())).toBe(
      "ce ff ff ff ff",
    );
    expect(hex(new RmpWriter().sint(4294967296n).toBytes())).toBe(
      "cf 00 00 00 01 00 00 00 00",
    );
  });
});

describe("RmpWriter.uint8 — compact form", () => {
  it("fixpos below 128, u8 marker at/above", () => {
    expect(hex(new RmpWriter().uint8(1).toBytes())).toBe("01");
    expect(hex(new RmpWriter().uint8(127).toBytes())).toBe("7f");
    expect(hex(new RmpWriter().uint8(128).toBytes())).toBe("cc 80");
    expect(hex(new RmpWriter().uint8(2).toBytes())).toBe("02");
  });
});

describe("RmpWriter.str/bin/arrayLen/nil", () => {
  it("str picks fixstr/str8/str16 by byte length", () => {
    expect(hex(new RmpWriter().str("hi").toBytes())).toBe("a2 68 69");
    // 32 bytes is NOT a fixstr (fixstr max is 31) -> str8.
    const s32 = "a".repeat(32);
    expect(hex(new RmpWriter().str(s32).toBytes()).slice(0, 8)).toBe(
      "d9 20 61",
    );
    const s256 = "b".repeat(256);
    const out = new RmpWriter().str(s256).toBytes();
    expect([out[0], out[1], out[2]]).toEqual([0xda, 0x01, 0x00]);
  });

  it("str uses UTF-8 byte length, not char count", () => {
    // "é" is 2 UTF-8 bytes -> fixstr len 2.
    const out = new RmpWriter().str("é").toBytes();
    expect([out[0], out.length]).toEqual([0xa2, 3]);
  });

  it("bin picks bin8/bin16 by length", () => {
    expect(hex(new RmpWriter().bin(new Uint8Array([1, 2, 3])).toBytes())).toBe(
      "c4 03 01 02 03",
    );
    const big = new Uint8Array(256).fill(7);
    const out = new RmpWriter().bin(big).toBytes();
    expect([out[0], out[1], out[2]]).toEqual([0xc5, 0x01, 0x00]);
  });

  it("arrayLen picks fixarray/array16", () => {
    expect(hex(new RmpWriter().arrayLen(13).toBytes())).toBe("9d");
    expect(hex(new RmpWriter().arrayLen(0).toBytes())).toBe("90");
    expect(hex(new RmpWriter().arrayLen(16).toBytes())).toBe("dc 00 10");
    expect(hex(new RmpWriter().arrayLen(70000).toBytes())).toBe(
      "dd 00 01 11 70",
    );
  });

  it("nil and optional", () => {
    expect(hex(new RmpWriter().nil().toBytes())).toBe("c0");
    const w = new RmpWriter();
    w.optional(undefined, (writer, v: number) => writer.u64(BigInt(v)));
    expect(hex(w.toBytes())).toBe("c0");
    const w2 = new RmpWriter();
    w2.optional(5, (writer, v: number) => writer.u64(BigInt(v)));
    expect(hex(w2.toBytes())).toBe("cf 00 00 00 00 00 00 00 05");
  });
});

describe("RmpReader", () => {
  it("reads ints across marker widths", () => {
    const w = new RmpWriter();
    w.u8(7).u64(300n).sint(-3n);
    const r = new RmpReader(w.toBytes());
    expect(r.readUint()).toBe(7n);
    expect(r.readInt()).toBe(300n);
    expect(r.readInt()).toBe(-3n);
    expect(r.atEnd).toBe(true);
  });

  it("reads str/bin/arrayLen/nil and tracks remaining", () => {
    const w = new RmpWriter();
    w.str("hello")
      .bin(new Uint8Array([1, 2]))
      .arrayLen(3)
      .nil();
    const bytes = w.toBytes();
    const r = new RmpReader(bytes);
    expect(r.readStr()).toBe("hello");
    expect([...r.readBin()]).toEqual([1, 2]);
    expect(r.readArrayLen()).toBe(3);
    expect(r.peekNil()).toBe(true);
    r.readNil();
    expect(r.atEnd).toBe(true);
    expect(r.remaining).toBe(0);
  });

  it("throws RmpReadError on truncation and wrong markers", () => {
    expect(() =>
      new RmpReader(new Uint8Array([0xd9, 5, 65])).readStr(),
    ).toThrow(RmpReadError);
    const r = new RmpReader(new RmpWriter().str("x").toBytes());
    expect(() => r.readBin()).toThrow(RmpReadError);
    expect(() => new RmpReader(new Uint8Array([])).readUint()).toThrow(
      RmpReadError,
    );
  });
});
