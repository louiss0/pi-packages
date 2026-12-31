import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AtuinKey } from "../crypto/key";
import {
  encryptSync,
  encryptedDataToJson,
  packEncryptedData,
  recordImplicitAssertion,
} from "../crypto/envelope";
import { openReadOnlySqlite } from "../../test/sqlite-fixtures";
import { makeSqliteDb } from "../../test/sqlite-fixtures";
import { checkResidualRecords } from "./local-records";

const KEY_A = AtuinKey.fromBytes(new Uint8Array(32).fill(7));
const KEY_B = AtuinKey.fromBytes(new Uint8Array(32).fill(9));

const HOST = "123e4567-e89b-42d3-a456-426614174000";

let dir: string;
let recordsPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-records-test-"));
  recordsPath = join(dir, "records.db");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const realDeps = { exists: existsSync, openSqlite: openReadOnlySqlite };

interface RowSpec {
  id: string;
  idx: number;
  host?: string;
  tag?: string;
  version?: string;
  key?: AtuinKey;
  /** Store as packed BLOBs (default) or legacy TEXT wire form. */
  form?: "blob" | "text";
}

function encryptedColumns(spec: RowSpec): {
  data: Uint8Array | string;
  cek: Uint8Array | string;
} {
  const key = spec.key ?? KEY_A;
  const assertion = recordImplicitAssertion({
    id: spec.id,
    idx: spec.idx,
    version: spec.version ?? "v1",
    tag: spec.tag ?? "history",
    host: spec.host ?? HOST,
  });
  const encrypted = encryptSync(
    new TextEncoder().encode(`payload-${spec.id}`),
    key,
    assertion,
  );
  if (spec.form === "text") {
    const wire = JSON.parse(encryptedDataToJson(encrypted)) as {
      data: string;
      content_encryption_key: string;
    };
    return { data: wire.data, cek: wire.content_encryption_key };
  }
  const packed = packEncryptedData(encrypted);
  return { data: packed.data, cek: packed.cek };
}

function makeRecordsDb(rows: RowSpec[]): void {
  makeSqliteDb(recordsPath, "records", { tables: ["records", "store"] });
  const db = new DatabaseSync(recordsPath);
  try {
    db.exec("DROP TABLE store");
    db.exec(
      `CREATE TABLE store (
        id TEXT PRIMARY KEY,
        idx INTEGER NOT NULL,
        host TEXT NOT NULL,
        tag TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        version TEXT NOT NULL,
        data BLOB,
        cek BLOB
      )`,
    );
    const insert = db.prepare(
      "INSERT INTO store (id, idx, host, tag, timestamp, version, data, cek) VALUES (?, ?, ?, ?, 0, ?, ?, ?)",
    );
    for (const row of rows) {
      if (row.tag === "packfile") {
        // Plaintext rows carry raw bytes, not an envelope.
        insert.run(
          row.id,
          row.idx,
          row.host ?? HOST,
          "packfile",
          row.version ?? "v1",
          new TextEncoder().encode("manifest-bytes"),
          new TextEncoder().encode(""),
        );
        continue;
      }
      const cols = encryptedColumns(row);
      insert.run(
        row.id,
        row.idx,
        row.host ?? HOST,
        row.tag ?? "history",
        row.version ?? "v1",
        cols.data,
        cols.cek,
      );
    }
  } finally {
    db.close();
  }
}

describe("checkResidualRecords", () => {
  it("returns absent when no records store exists", () => {
    const result = checkResidualRecords(
      { kind: "file", path: recordsPath },
      KEY_A,
      realDeps,
    );
    expect(result).toEqual({ kind: "absent" });
  });

  it("returns unknown for non-file locations", () => {
    const result = checkResidualRecords({ kind: "memory" }, KEY_A, realDeps);
    expect(result.kind).toBe("unknown");
  });

  it("returns clear when the store has only packfile rows", () => {
    makeRecordsDb([{ id: "r1", idx: 0, tag: "packfile" }]);
    const result = checkResidualRecords(
      { kind: "file", path: recordsPath },
      KEY_A,
      realDeps,
    );
    expect(result).toEqual({ kind: "clear", encryptedRows: 0 });
  });

  it("returns decryptable when all records decrypt under the key (blob form)", () => {
    makeRecordsDb([
      { id: "r1", idx: 0, key: KEY_A },
      { id: "r2", idx: 1, key: KEY_A, tag: "kv" },
      { id: "r3", idx: 2, tag: "packfile" },
    ]);
    const result = checkResidualRecords(
      { kind: "file", path: recordsPath },
      KEY_A,
      realDeps,
    );
    expect(result).toEqual({ kind: "decryptable", encryptedRows: 2 });
  });

  it("returns decryptable for legacy TEXT wire rows", () => {
    makeRecordsDb([{ id: "r1", idx: 0, key: KEY_A, form: "text" }]);
    const result = checkResidualRecords(
      { kind: "file", path: recordsPath },
      KEY_A,
      realDeps,
    );
    expect(result).toEqual({ kind: "decryptable", encryptedRows: 1 });
  });

  it("returns undecryptable when records were made under a different key", () => {
    makeRecordsDb([{ id: "r1", idx: 0, key: KEY_B }]);
    const result = checkResidualRecords(
      { kind: "file", path: recordsPath },
      KEY_A,
      realDeps,
    );
    expect(result).toEqual({
      kind: "undecryptable",
      encryptedRows: 1,
      failures: 1,
    });
  });

  it("returns unknown for a divergent schema", () => {
    makeSqliteDb(recordsPath, "records", {
      migrations: [],
      tables: ["records", "store"],
    });
    const result = checkResidualRecords(
      { kind: "file", path: recordsPath },
      KEY_A,
      realDeps,
    );
    expect(result.kind).toBe("unknown");
  });
});
