/**
 * Minimal MessagePack (rmp 0.8.x) encoder covering exactly the subset
 * Atuin 18.30.x record serialization uses
 * (`atuin_common::rmp::encode`): strict-width integers, compact signed
 * integers, length-prefixed strings/binaries, array lengths, nil, and
 * optional values.
 *
 * Marker choices mirror `rmp` exactly so encoded bytes are identical to
 * upstream output — this is a wire-format contract, not an approximation:
 *
 * - `write_u8/u16/u32/u64` are STRICT width (marker + fixed bytes), e.g.
 *   `write_u8(0)` emits `0xcc 0x00`, not a fixint.
 * - `write_sint` picks the smallest representation but always uses signed
 *   markers for negatives (fixneg / i8 / i16 / i32 / i64) and unsigned
 *   markers for non-negatives (fixpos / u8 / u16 / u32 / u64).
 * - `write_uint8`/`write_uint` are the compact forms (fixpos when < 128).
 * - `write_str`/`write_bin` pick fixstr/bin8/bin16/bin32 by BYTE length.
 * - `write_array_len` picks fixarray/array16/array32.
 * - `write_nil` is `0xc0`; `write_optional` emits nil for `None`.
 */

/** Marker bytes (msgpack spec). */
const MARKER = {
  fixPosMax: 0x7f,
  fixArrayBase: 0x90,
  fixStrBase: 0xa0,
  nil: 0xc0,
  bin8: 0xc4,
  bin16: 0xc5,
  bin32: 0xc6,
  u8: 0xcc,
  u16: 0xcd,
  u32: 0xce,
  u64: 0xcf,
  i8: 0xd0,
  i16: 0xd1,
  i32: 0xd2,
  i64: 0xd3,
  fixNegBase: 0xe0,
  str8: 0xd9,
  str16: 0xda,
  str32: 0xdb,
  array16: 0xdc,
  array32: 0xdd,
} as const;

const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const U64_MAX = (1n << 64n) - 1n;

/** Accumulates msgpack bytes; all multi-byte ints are big-endian. */
export class RmpWriter {
  private readonly chunks: number[] = [];

  /** rmp `write_u8`: marker `0xcc` + one byte (strict 2-byte form). */
  u8(val: number): this {
    this.assertU32(val, 0xff, "u8");
    this.chunks.push(MARKER.u8, val);
    return this;
  }

  /** rmp `write_u16`: marker `0xcd` + 2 bytes BE. */
  u16(val: number): this {
    this.assertU32(val, 0xffff, "u16");
    this.chunks.push(MARKER.u16, (val >> 8) & 0xff, val & 0xff);
    return this;
  }

  /** rmp `write_u32`: marker `0xce` + 4 bytes BE. */
  u32(val: number): this {
    this.assertU32(val, 0xffff_ffff, "u32");
    this.chunks.push(
      MARKER.u32,
      (val >>> 24) & 0xff,
      (val >>> 16) & 0xff,
      (val >>> 8) & 0xff,
      val & 0xff,
    );
    return this;
  }

  /** rmp `write_u64`: marker `0xcf` + 8 bytes BE. */
  u64(val: bigint): this {
    if (val < 0n || val > U64_MAX) {
      throw new RangeError(`u64 out of range: ${val}`);
    }
    this.chunks.push(MARKER.u64);
    for (let shift = 56n; shift >= 0n; shift -= 8n) {
      this.chunks.push(Number((val >> shift) & 0xffn));
    }
    return this;
  }

  /**
   * rmp `write_sint`: smallest representation, signed markers for
   * negatives, unsigned markers for non-negatives.
   */
  sint(val: bigint): this {
    if (val < I64_MIN || val > I64_MAX) {
      throw new RangeError(`sint out of range: ${val}`);
    }
    if (val >= -32n && val < 0n) {
      // FixNeg: single byte 0xe0..0xff (two's-complement low byte).
      this.chunks.push(Number(val & 0xffn));
      return this;
    }
    if (val >= -128n && val < -32n) {
      return this.iN(MARKER.i8, val, 8);
    }
    if (val >= -32768n && val < -128n) {
      return this.iN(MARKER.i16, val, 16);
    }
    if (val >= -2147483648n && val < -32768n) {
      return this.iN(MARKER.i32, val, 32);
    }
    if (val < -2147483648n) {
      return this.iN(MARKER.i64, val, 64);
    }
    // Non-negative: fixpos / u8 / u16 / u32 / u64 (rmp write_sint tail).
    if (val < 128n) {
      this.chunks.push(Number(val));
      return this;
    }
    if (val < 256n) {
      this.chunks.push(MARKER.u8, Number(val));
      return this;
    }
    if (val < 65536n) {
      this.chunks.push(
        MARKER.u16,
        Number((val >> 8n) & 0xffn),
        Number(val & 0xffn),
      );
      return this;
    }
    if (val < 4294967296n) {
      this.chunks.push(
        MARKER.u32,
        Number((val >> 24n) & 0xffn),
        Number((val >> 16n) & 0xffn),
        Number((val >> 8n) & 0xffn),
        Number(val & 0xffn),
      );
      return this;
    }
    return this.u64(val);
  }

  /** rmp `write_uint8`: fixpos when < 128, else `0xcc` + byte. */
  uint8(val: number): this {
    this.assertU32(val, 0xff, "uint8");
    if (val < 128) {
      this.chunks.push(val);
    } else {
      this.chunks.push(MARKER.u8, val);
    }
    return this;
  }

  /** rmp `write_str`: length marker (byte length) + UTF-8 bytes. */
  str(value: string): this {
    const bytes = new TextEncoder().encode(value);
    const len = bytes.length;
    if (len < 32) {
      this.chunks.push(MARKER.fixStrBase | len);
    } else if (len < 256) {
      this.chunks.push(MARKER.str8, len);
    } else if (len <= 0xffff) {
      this.chunks.push(MARKER.str16, (len >> 8) & 0xff, len & 0xff);
    } else {
      if (len > 0xffff_ffff) {
        throw new RangeError(`str too long: ${len}`);
      }
      this.chunks.push(
        MARKER.str32,
        (len >>> 24) & 0xff,
        (len >>> 16) & 0xff,
        (len >>> 8) & 0xff,
        len & 0xff,
      );
    }
    for (const byte of bytes) this.chunks.push(byte);
    return this;
  }

  /** rmp `write_bin`: bin8/bin16/bin32 length marker + raw bytes. */
  bin(data: Uint8Array): this {
    const len = data.length;
    if (len < 256) {
      this.chunks.push(MARKER.bin8, len);
    } else if (len <= 0xffff) {
      this.chunks.push(MARKER.bin16, (len >> 8) & 0xff, len & 0xff);
    } else {
      if (len > 0xffff_ffff) {
        throw new RangeError(`bin too long: ${len}`);
      }
      this.chunks.push(
        MARKER.bin32,
        (len >>> 24) & 0xff,
        (len >>> 16) & 0xff,
        (len >>> 8) & 0xff,
        len & 0xff,
      );
    }
    for (const byte of data) this.chunks.push(byte);
    return this;
  }

  /** rmp `write_array_len`: fixarray/array16/array32. */
  arrayLen(len: number): this {
    if (!Number.isSafeInteger(len) || len < 0) {
      throw new RangeError(`array length out of range: ${len}`);
    }
    if (len < 16) {
      this.chunks.push(MARKER.fixArrayBase | len);
    } else if (len <= 0xffff) {
      this.chunks.push(MARKER.array16, (len >> 8) & 0xff, len & 0xff);
    } else {
      if (len > 0xffff_ffff) {
        throw new RangeError(`array too long: ${len}`);
      }
      this.chunks.push(
        MARKER.array32,
        (len >>> 24) & 0xff,
        (len >>> 16) & 0xff,
        (len >>> 8) & 0xff,
        len & 0xff,
      );
    }
    return this;
  }

  /** rmp `write_nil` (`0xc0`). */
  nil(): this {
    this.chunks.push(MARKER.nil);
    return this;
  }

  /** rmp `write_optional`: nil for `undefined`, else `write(value)`. */
  optional<T>(
    value: T | undefined,
    write: (writer: this, value: T) => void,
  ): this {
    if (value === undefined) {
      return this.nil();
    }
    write(this, value);
    return this;
  }

  /** Materialize the accumulated bytes. */
  toBytes(): Uint8Array {
    return Uint8Array.from(this.chunks);
  }

  private iN(marker: number, val: bigint, bits: number): this {
    // Emit `bits`-wide two's-complement big-endian after the marker.
    // BigInt bitwise ops use infinite-precision two's complement, so the
    // mask yields the correct low `bits` for negative values too.
    const masked = val & ((1n << BigInt(bits)) - 1n);
    this.chunks.push(marker);
    for (let shift = BigInt(bits - 8); shift >= 0n; shift -= 8n) {
      this.chunks.push(Number((masked >> shift) & 0xffn));
    }
    return this;
  }

  private assertU32(val: number, max: number, name: string): void {
    if (!Number.isSafeInteger(val) || val < 0 || val > max) {
      throw new RangeError(`${name} out of range: ${val}`);
    }
  }
}
