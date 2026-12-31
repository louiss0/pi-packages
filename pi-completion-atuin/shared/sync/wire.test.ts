import { describe, expect, it } from "vitest";

import type { RecordStatusIndex } from "../records/store";
import { parseJsonExact } from "./json";
import {
  compareSyncDiff,
  diffRecordStatus,
  parseRecordStatusIndex,
  parseSyncRecord,
  recordToJson,
  resolveSyncOperations,
  type SyncDiff,
  type SyncOperation,
  type SyncRecord,
} from "./wire";

const HOST_A = "00000000-0000-7000-8000-0000000000aa";
const HOST_B = "00000000-0000-7000-8000-0000000000bb";
const HOST_C = "00000000-0000-7000-8000-0000000000cc";

function index(entries: [string, Record<string, number>][]): RecordStatusIndex {
  const hosts: Record<string, Record<string, number>> = {};
  for (const [host, tags] of entries) hosts[host] = tags;
  return { hosts };
}

function seriesOf(op: SyncOperation): string {
  return `${op.series.hostId}/${op.series.tag}`;
}

function opShapes(ops: SyncOperation[]): unknown[] {
  return ops.map((op) => {
    switch (op.kind) {
      case "noop":
        return { kind: "noop", series: seriesOf(op) };
      case "upload":
        return {
          kind: "upload",
          series: seriesOf(op),
          local: op.local,
          remote: op.remote,
        };
      case "download":
        return { kind: "download", series: seriesOf(op), remote: op.remote };
    }
  });
}

describe("diffRecordStatus", () => {
  it("produces no diff for identical indexes", () => {
    const a = index([[HOST_A, { history: 4, kv: 1 }]]);
    const b = index([[HOST_A, { history: 4, kv: 1 }]]);
    expect(diffRecordStatus(a, b)).toEqual([]);
  });

  it("covers every local-vs-remote tail combination", () => {
    const local = index([[HOST_A, { history: 2, kv: 1, script: 0 }]]);
    const remote = index([[HOST_A, { history: 5, kv: 1 }]]);
    // kv equal -> dropped; history remote-ahead; script local-only.
    const diffs = diffRecordStatus(local, remote);
    expect(diffs).toEqual([
      {
        series: { hostId: HOST_A, tag: "history" },
        local: 2,
        remote: 5,
      },
      {
        series: { hostId: HOST_A, tag: "script" },
        local: 0,
        remote: undefined,
      },
    ]);
  });

  it("sees remote-only series the local index lacks", () => {
    const local = index([[HOST_A, { history: 0 }]]);
    const remote = index([
      [HOST_A, { history: 0, "future-tag": 9 }],
      [HOST_B, { history: 3 }],
    ]);
    const diffs = diffRecordStatus(local, remote);
    expect(
      diffs.map((d) => [d.series.hostId, d.series.tag, d.local, d.remote]),
    ).toEqual([
      [HOST_A, "future-tag", undefined, 9],
      [HOST_B, "history", undefined, 3],
    ]);
  });

  it("sorts diffs by (host, tag, local, remote) like upstream Diff::Ord", () => {
    const local = index([
      [HOST_B, { history: 1 }],
      [HOST_A, { kv: 2 }],
    ]);
    const remote = index([[HOST_A, { history: 0 }]]);
    const diffs = diffRecordStatus(local, remote);
    // HOST_A/kv (local-only) sorts before HOST_A/history? No: kv > history
    // lexically? "history" < "kv" — so history first, then kv, then HOST_B.
    expect(diffs.map((d) => `${d.series.hostId}/${d.series.tag}`)).toEqual([
      `${HOST_A}/history`,
      `${HOST_A}/kv`,
      `${HOST_B}/history`,
    ]);
    expect(
      diffs.every((d, i) => i === 0 || compareSyncDiff(diffs[i - 1]!, d) <= 0),
    ).toBe(true);
  });
});

describe("resolveSyncOperations", () => {
  it("resolves each diff shape like upstream operations_resolves_each_diff", () => {
    const series = { hostId: HOST_A, tag: "history" };
    const seriesName = `${HOST_A}/history`;
    const cases: [number | undefined, number | undefined, unknown][] = [
      [
        0,
        undefined,
        { kind: "upload", series: seriesName, local: 0, remote: undefined },
      ],
      [2, 0, { kind: "upload", series: seriesName, local: 2, remote: 0 }],
      [undefined, 3, { kind: "download", series: seriesName, remote: 3 }],
      [0, 2, { kind: "download", series: seriesName, remote: 2 }],
      [1, 1, { kind: "noop", series: seriesName }],
    ];
    for (const [local, remote, expected] of cases) {
      const ops = resolveSyncOperations([{ series, local, remote }]);
      expect(opShapes(ops)).toEqual([expected]);
    }
    expect(() =>
      resolveSyncOperations([{ series, local: undefined, remote: undefined }]),
    ).toThrowError(/nothing for local or remote/);
  });

  it("orders operations (kind, host, tag-priority, tag) — the golden sequence", () => {
    // Mirrors upstream `build_complex_diff`: downloads sort by (host, tag)
    // with packfile first per host; uploads and noops likewise; all noops <
    // all uploads < all downloads.
    const diffs: SyncDiff[] = [
      // downloads
      {
        series: { hostId: HOST_C, tag: "history" },
        local: undefined,
        remote: 4,
      },
      {
        series: { hostId: HOST_A, tag: "packfile" },
        local: undefined,
        remote: 1,
      },
      {
        series: { hostId: HOST_A, tag: "history" },
        local: undefined,
        remote: 2,
      },
      { series: { hostId: HOST_B, tag: "kv" }, local: undefined, remote: 0 },
      // uploads
      {
        series: { hostId: HOST_C, tag: "script" },
        local: 3,
        remote: undefined,
      },
      {
        series: { hostId: HOST_A, tag: "dotfiles-var" },
        local: 0,
        remote: undefined,
      },
      { series: { hostId: HOST_B, tag: "history" }, local: 2, remote: 0 },
      // noop
      { series: { hostId: HOST_A, tag: "ai-session" }, local: 7, remote: 7 },
    ];
    const ops = resolveSyncOperations(diffs);
    expect(opShapes(ops)).toEqual([
      { kind: "noop", series: `${HOST_A}/ai-session` },
      {
        kind: "upload",
        series: `${HOST_A}/dotfiles-var`,
        local: 0,
        remote: undefined,
      },
      { kind: "upload", series: `${HOST_B}/history`, local: 2, remote: 0 },
      {
        kind: "upload",
        series: `${HOST_C}/script`,
        local: 3,
        remote: undefined,
      },
      // downloads: HOST_A packfile before history (tag priority), then HOST_B,
      // then HOST_C — all before... wait, kind rank dominates: downloads last.
      { kind: "download", series: `${HOST_A}/packfile`, remote: 1 },
      { kind: "download", series: `${HOST_A}/history`, remote: 2 },
      { kind: "download", series: `${HOST_B}/kv`, remote: 0 },
      { kind: "download", series: `${HOST_C}/history`, remote: 4 },
    ]);
  });

  it("is a pure function of the diff list (stable for identical input)", () => {
    const diffs: SyncDiff[] = [
      { series: { hostId: HOST_B, tag: "history" }, local: 5, remote: 2 },
      { series: { hostId: HOST_A, tag: "history" }, local: 1, remote: 9 },
    ];
    expect(resolveSyncOperations(diffs)).toEqual(resolveSyncOperations(diffs));
  });
});

describe("record wire codec", () => {
  const record: SyncRecord = {
    id: "018f3c2a-7b1e-7a3c-9f2d-1a2b3c4d5e6f",
    idx: 42,
    hostId: HOST_A,
    timestampNs: 1_800_000_000_123_456_789n, // > 2^53 — must survive exactly
    version: "v2",
    tag: "history",
    data: { raw: "v4.local.abc", cek: '{"wpk":"w","kid":"k"}' },
  };

  it("serializes with the upstream field order and names", () => {
    const json = recordToJson(record);
    expect(json).toBe(
      `{"id":"018f3c2a-7b1e-7a3c-9f2d-1a2b3c4d5e6f","idx":42,` +
        `"host":{"id":"${HOST_A}","name":""},` +
        `"timestamp":1800000000123456789,"version":"v2","tag":"history",` +
        `"data":{"data":"v4.local.abc","content_encryption_key":"{\\"wpk\\":\\"w\\",\\"kid\\":\\"k\\"}"}}`,
    );
  });

  it("round-trips through parseJsonExact + parseSyncRecord exactly", () => {
    const parsed = parseSyncRecord(parseJsonExact(recordToJson(record)));
    expect(parsed).toEqual(record);
    expect(parsed.timestampNs).toBe(1_800_000_000_123_456_789n);
  });

  it("keeps a >2^53 timestamp exact where JSON.parse would round it", () => {
    const value = parseJsonExact(recordToJson(record));
    const plain = JSON.parse(recordToJson(record)) as { timestamp: number };
    // JSON.parse collapses the u64 to a double, losing nanoseconds; the
    // exact parser preserves it as a bigint.
    expect(BigInt(plain.timestamp)).not.toBe(record.timestampNs);
    expect(parseSyncRecord(value).timestampNs).toBe(record.timestampNs);
  });

  it("accepts the historical raw/cek aliases inside data", () => {
    const json = recordToJson(record).replace(
      '"data":"v4.local.abc","content_encryption_key"',
      '"raw":"v4.local.abc","cek"',
    );
    const parsed = parseSyncRecord(parseJsonExact(json));
    expect(parsed.data).toEqual(record.data);
  });

  it("normalizes uuid spellings and rejects malformed records", () => {
    const simple = recordToJson(record)
      .replace(record.id, record.id.replaceAll("-", "").toUpperCase())
      .replace(HOST_A, HOST_A.replaceAll("-", ""));
    const parsed = parseSyncRecord(parseJsonExact(simple));
    expect(parsed.id).toBe(record.id);
    expect(parsed.hostId).toBe(HOST_A);

    expect(() => parseSyncRecord(parseJsonExact("42"))).toThrowError(
      /not an object/,
    );
    expect(() =>
      parseSyncRecord(
        parseJsonExact(recordToJson(record).replace('"idx":42', '"idx":"42"')),
      ),
    ).toThrowError(/idx/);
    expect(() =>
      parseSyncRecord(
        parseJsonExact(
          recordToJson(record).replace('"tag":"history"', '"tag":7'),
        ),
      ),
    ).toThrowError(/tag/);
  });

  it("parses the record-status index and rejects bad hosts", () => {
    const status = parseRecordStatusIndex(
      parseJsonExact(
        `{"hosts":{"${HOST_A}":{"history":7,"future-tag":2},"${HOST_B}":{"kv":0}}}`,
      ),
    );
    expect(status.hosts[HOST_A]).toEqual({ history: 7, "future-tag": 2 });
    expect(status.hosts[HOST_B]).toEqual({ kv: 0 });

    expect(() =>
      parseRecordStatusIndex(
        parseJsonExact('{"hosts":{"not-a-uuid":{"history":1}}}'),
      ),
    ).toThrowError(/UUID/);
    expect(() =>
      parseRecordStatusIndex(parseJsonExact('{"hosts":[]}')),
    ).toThrowError(/hosts/);
  });
});
