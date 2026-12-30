import { describe, expect, it } from "vitest";

import { parseShellSessionStartNs, uuidv7 } from "./session";

const GREGORIAN_TO_UNIX_100NS = 0x01b21dd213814000n;

/** Build a UUID string from raw bytes (test helper). */
function uuidFromBytes(bytes: number[]): string {
  const hex = bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** UUIDv1 embedding `ticks100ns` (100-ns intervals since 1582). */
function uuidV1(ticks100ns: bigint): string {
  const bytes = new Array<number>(16).fill(0);
  const low = ticks100ns & 0xffffffffn;
  const mid = (ticks100ns >> 32n) & 0xffffn;
  const hi = (ticks100ns >> 48n) & 0x0fffn;
  bytes[0] = Number((low >> 24n) & 0xffn);
  bytes[1] = Number((low >> 16n) & 0xffn);
  bytes[2] = Number((low >> 8n) & 0xffn);
  bytes[3] = Number(low & 0xffn);
  bytes[4] = Number((mid >> 8n) & 0xffn);
  bytes[5] = Number(mid & 0xffn);
  bytes[6] = 0x10 | Number((hi >> 8n) & 0x0fn);
  bytes[7] = Number(hi & 0xffn);
  bytes[8] = 0x80;
  return uuidFromBytes(bytes);
}

/** UUIDv6 embedding `ticks100ns`. */
function uuidV6(ticks100ns: bigint): string {
  const bytes = new Array<number>(16).fill(0);
  const high48 = ticks100ns >> 12n;
  const low12 = ticks100ns & 0xfffn;
  for (let i = 0; i < 6; i += 1) {
    bytes[i] = Number((high48 >> BigInt((5 - i) * 8)) & 0xffn);
  }
  bytes[6] = 0x60 | Number((low12 >> 8n) & 0x0fn);
  bytes[7] = Number(low12 & 0xffn);
  bytes[8] = 0x80;
  return uuidFromBytes(bytes);
}

/** UUIDv7 embedding `unixMs`. */
function uuidV7(unixMs: bigint): string {
  const bytes = new Array<number>(16).fill(0);
  for (let i = 0; i < 6; i += 1) {
    bytes[i] = Number((unixMs >> BigInt((5 - i) * 8)) & 0xffn);
  }
  bytes[6] = 0x70;
  bytes[8] = 0x80;
  return uuidFromBytes(bytes);
}

describe("parseShellSessionStartNs", () => {
  it("extracts the start from a UUIDv7 (hyphenated and simple forms)", () => {
    const ms = 1_704_067_200_000n; // 2024-01-01T00:00:00Z
    const id = uuidV7(ms);
    expect(parseShellSessionStartNs(id)).toBe(ms * 1_000_000n);
    expect(parseShellSessionStartNs(id.replaceAll("-", ""))).toBe(
      ms * 1_000_000n,
    );
  });

  it("extracts the start from UUIDv1 and v6 tick timestamps", () => {
    const unixNanos = 1_704_067_200_000_000_000n;
    const ticks = unixNanos / 100n + GREGORIAN_TO_UNIX_100NS;
    // v1/v6 keep 100-ns precision; compare at that granularity.
    const expected = (unixNanos / 100n) * 100n;
    expect(parseShellSessionStartNs(uuidV1(ticks))).toBe(expected);
    expect(parseShellSessionStartNs(uuidV6(ticks))).toBe(expected);
  });

  it("returns undefined for non-UUID and non-temporal versions", () => {
    expect(parseShellSessionStartNs("not-a-uuid")).toBeUndefined();
    expect(parseShellSessionStartNs("")).toBeUndefined();
    // v4 has no embedded timestamp.
    const v4 = uuidFromBytes([
      0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0x43, 0xde, 0xf0, 0x12, 0x34, 0x56,
      0x78, 0x9a, 0xbc, 0xde,
    ]);
    expect(parseShellSessionStartNs(v4)).toBeUndefined();
  });
});

describe("uuidv7", () => {
  it("round-trips through parseShellSessionStartNs", () => {
    const now = new Date("2024-06-01T12:00:00.000Z");
    const id = uuidv7(now, () => new Uint8Array(10).fill(0x5a));
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(parseShellSessionStartNs(id)).toBe(
      BigInt(now.getTime()) * 1_000_000n,
    );
  });

  it("produces distinct ids and honours injected randomness", () => {
    const a = uuidv7(1_700_000_000_000, () => new Uint8Array(10).fill(1));
    const b = uuidv7(1_700_000_000_000, () => new Uint8Array(10).fill(2));
    expect(a).not.toBe(b);
    expect(a.slice(14, 15)).toBe("7");
    expect(["8", "9", "a", "b"]).toContain(a.charAt(19));
  });
});
