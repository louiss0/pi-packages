import { describe, expect, it } from "vitest";

import { AtuinKey } from "../crypto/key";
import {
  encryptSync,
  encryptedDataToJson,
  packEncryptedData,
} from "../crypto/envelope";
import { recordImplicitAssertion } from "../crypto/envelope";
import type { LegacySyncClient } from "./http";
import {
  parseRecordStatusIndex,
  parseRemoteRecord,
  pickVerificationSeries,
  verifyKeyAgainstRemote,
} from "./remote-verify";

const KEY_A = AtuinKey.fromBytes(new Uint8Array(32).fill(1));
const KEY_B = AtuinKey.fromBytes(new Uint8Array(32).fill(2));

const HOST = "123e4567-e89b-42d3-a456-426614174000";
const RECORD_ID = "223e4567-e89b-42d3-a456-426614174001";

function encryptedRecordJson(key: AtuinKey) {
  const assertion = recordImplicitAssertion({
    id: RECORD_ID,
    idx: 0,
    version: "v1",
    tag: "history",
    host: HOST,
  });
  const encrypted = encryptSync(
    new TextEncoder().encode("hello"),
    key,
    assertion,
  );
  const packed = packEncryptedData(encrypted);
  return {
    id: RECORD_ID,
    idx: 0,
    host: { id: HOST, name: "test-host" },
    version: "v1",
    tag: "history",
    timestamp: 1700000000,
    data: JSON.parse(encryptedDataToJson(encrypted)),
    // packed form is what BLOB rows hold; the wire `data` field is the JSON
    // {"data","content_encryption_key"} object either way.
    _packed: packed,
  };
}

function clientWith(overrides: Partial<LegacySyncClient>): LegacySyncClient {
  return {
    login: async () => ({ session: "s" }),
    changePassword: async () => undefined,
    register: async () => ({ session: "s" }),
    recordStatus: async () => ({ hosts: {} }),
    recordNext: async () => [],
    ...overrides,
  };
}

describe("parseRecordStatusIndex", () => {
  it("flattens hosts/tags into series", () => {
    const series = parseRecordStatusIndex({
      hosts: {
        [HOST]: { history: 3, packfile: 1 },
        "other-host": { kv: 0 },
      },
    });
    expect(series).toEqual([
      { host: HOST, tag: "history" },
      { host: HOST, tag: "packfile" },
      { host: "other-host", tag: "kv" },
    ]);
  });

  it("rejects malformed shapes", () => {
    expect(parseRecordStatusIndex(null)).toBeUndefined();
    expect(parseRecordStatusIndex({})).toBeUndefined();
    expect(parseRecordStatusIndex({ hosts: "x" })).toBeUndefined();
    expect(parseRecordStatusIndex({ hosts: { h: "x" } })).toBeUndefined();
    expect(
      parseRecordStatusIndex({ hosts: { h: { t: "nan" } } }),
    ).toBeUndefined();
    expect(parseRecordStatusIndex({ hosts: { h: { t: -1 } } })).toBeUndefined();
  });
});

describe("pickVerificationSeries", () => {
  it("skips packfile and picks deterministically", () => {
    const picked = pickVerificationSeries([
      { host: "b", tag: "history" },
      { host: "a", tag: "packfile" },
      { host: "a", tag: "history" },
    ]);
    expect(picked).toEqual({ host: "a", tag: "history" });
  });

  it("returns undefined when only plaintext series exist", () => {
    expect(
      pickVerificationSeries([{ host: "a", tag: "packfile" }]),
    ).toBeUndefined();
    expect(pickVerificationSeries([])).toBeUndefined();
  });
});

describe("parseRemoteRecord", () => {
  it("parses a wire record into assertion + encrypted data", () => {
    const json = encryptedRecordJson(KEY_A);
    const parsed = parseRemoteRecord(json);
    expect(parsed).toBeDefined();
    expect(parsed?.assertion).toContain(`"id":"${RECORD_ID}"`);
    expect(parsed?.assertion).toContain(`"host":"${HOST}"`);
    expect(parsed?.encrypted.raw).toMatch(/^v4\.local\./);
  });

  it("rejects malformed records", () => {
    expect(parseRemoteRecord(null)).toBeUndefined();
    expect(parseRemoteRecord({})).toBeUndefined();
    expect(parseRemoteRecord({ id: "x" })).toBeUndefined();
    expect(
      parseRemoteRecord({ ...encryptedRecordJson(KEY_A), idx: -1 }),
    ).toBeUndefined();
    expect(
      parseRemoteRecord({ ...encryptedRecordJson(KEY_A), data: "nope" }),
    ).toBeUndefined();
    expect(
      parseRemoteRecord({
        ...encryptedRecordJson(KEY_A),
        host: { name: "no-id" },
      }),
    ).toBeUndefined();
  });
});

describe("verifyKeyAgainstRemote", () => {
  it("returns valid when the index has no encrypted series", async () => {
    const client = clientWith({
      recordStatus: async () => ({
        hosts: { [HOST]: { packfile: 2 } },
      }),
    });
    await expect(verifyKeyAgainstRemote(client, "tok", KEY_A)).resolves.toBe(
      "valid",
    );
  });

  it("returns valid when the series page is empty", async () => {
    const client = clientWith({
      recordStatus: async () => ({
        hosts: { [HOST]: { history: 1 } },
      }),
      recordNext: async () => [],
    });
    await expect(verifyKeyAgainstRemote(client, "tok", KEY_A)).resolves.toBe(
      "valid",
    );
  });

  it("returns valid when the record decrypts under the key", async () => {
    const record = encryptedRecordJson(KEY_A);
    const client = clientWith({
      recordStatus: async () => ({
        hosts: { [HOST]: { history: 1 } },
      }),
      recordNext: async () => [record],
    });
    await expect(verifyKeyAgainstRemote(client, "tok", KEY_A)).resolves.toBe(
      "valid",
    );
  });

  it("returns wrong-key when the record does not decrypt", async () => {
    const record = encryptedRecordJson(KEY_A);
    const client = clientWith({
      recordStatus: async () => ({
        hosts: { [HOST]: { history: 1 } },
      }),
      recordNext: async () => [record],
    });
    await expect(verifyKeyAgainstRemote(client, "tok", KEY_B)).resolves.toBe(
      "wrong-key",
    );
  });

  it("returns unreachable on transport errors", async () => {
    const client = clientWith({
      recordStatus: async () => {
        throw new Error("connection refused");
      },
    });
    await expect(verifyKeyAgainstRemote(client, "tok", KEY_A)).resolves.toBe(
      "unreachable",
    );
  });

  it("returns unreachable on malformed index or page", async () => {
    const badIndex = clientWith({
      recordStatus: async () => ({ nope: true }),
    });
    await expect(verifyKeyAgainstRemote(badIndex, "tok", KEY_A)).resolves.toBe(
      "unreachable",
    );

    const badPage = clientWith({
      recordStatus: async () => ({ hosts: { [HOST]: { history: 1 } } }),
      recordNext: async () => ({ not: "an array" }),
    });
    await expect(verifyKeyAgainstRemote(badPage, "tok", KEY_A)).resolves.toBe(
      "unreachable",
    );
  });
});
