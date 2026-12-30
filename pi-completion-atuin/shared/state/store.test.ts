import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  makeSqliteDb,
  openReadOnlySqlite,
  pinnedMigrationRows,
} from "../../test/sqlite-fixtures";
import { inspectStore, verifyPinnedSchema } from "./store";
import type { AtuinStoreKind } from "./types";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-store-test-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const deps = {
  exists: (path: string) => existsSync(path),
  openSqlite: openReadOnlySqlite,
};

describe("inspectStore", () => {
  it("reports missing for an absent file", () => {
    const result = inspectStore(
      "history",
      { kind: "file", path: join(dir, "nope.db") },
      deps,
    );
    expect(result.state).toBe("missing");
    expect(result.writeCompatible).toBe(false);
    expect(result.locationKind).toBe("file");
  });

  it("reports unknown for :memory: and URI locations", () => {
    for (const location of [
      { kind: "memory" } as const,
      { kind: "uri", value: "file:memdb?mode=memory" } as const,
    ]) {
      const result = inspectStore("history", location, deps);
      expect(result.state).toBe("unknown");
      expect(result.writeCompatible).toBe(false);
    }
  });

  it("reports unknown for a non-SQLite file", () => {
    const path = join(dir, "garbage.db");
    writeFileSync(path, "this is not sqlite at all");
    const result = inspectStore("history", { kind: "file", path }, deps);
    expect(result.state).toBe("unknown");
    expect(result.writeCompatible).toBe(false);
  });

  it("reports compatible for a fully pinned history.db", () => {
    const path = join(dir, "history.db");
    makeSqliteDb(path, "history");
    const result = inspectStore("history", { kind: "file", path }, deps);
    expect(result.state).toBe("compatible");
    expect(result.writeCompatible).toBe(true);
    expect(result.schemaVersion).toBe(20261220000000);
    expect(result.appliedMigrations).toBe(13);
  });

  it("reports compatible for pinned records.db and meta.db", () => {
    for (const kind of ["records", "meta"] as const) {
      const path = join(dir, `${kind}.db`);
      makeSqliteDb(path, kind);
      const result = inspectStore(kind, { kind: "file", path }, deps);
      expect(result.state).toBe("compatible");
      expect(result.writeCompatible).toBe(true);
    }
  });

  it("reports incompatible/outdated when pinned migrations are missing", () => {
    const path = join(dir, "history.db");
    makeSqliteDb(path, "history", {
      migrations: pinnedMigrationRows("history").slice(0, -1),
    });
    const result = inspectStore("history", { kind: "file", path }, deps);
    expect(result.state).toBe("incompatible");
    expect(result.mismatch).toBe("outdated");
    expect(result.writeCompatible).toBe(false);
    expect(result.appliedMigrations).toBe(12);
  });

  it("reports incompatible/ahead when unknown migrations are applied", () => {
    const path = join(dir, "history.db");
    makeSqliteDb(path, "history", { extraVersions: [20270101000000] });
    const result = inspectStore("history", { kind: "file", path }, deps);
    expect(result.state).toBe("incompatible");
    expect(result.mismatch).toBe("ahead");
  });

  it("reports incompatible/checksum-mismatch on divergent migration bytes", () => {
    const path = join(dir, "history.db");
    const rows = pinnedMigrationRows("history");
    rows[0] = { ...rows[0]!, checksum: "00".repeat(48) };
    makeSqliteDb(path, "history", { migrations: rows });
    const result = inspectStore("history", { kind: "file", path }, deps);
    expect(result.state).toBe("incompatible");
    expect(result.mismatch).toBe("checksum-mismatch");
  });

  it("reports incompatible/failed-migration on a failed sqlx row", () => {
    const path = join(dir, "history.db");
    const rows = pinnedMigrationRows("history");
    rows[3] = { ...rows[3]!, success: false };
    makeSqliteDb(path, "history", { migrations: rows });
    const result = inspectStore("history", { kind: "file", path }, deps);
    expect(result.state).toBe("incompatible");
    expect(result.mismatch).toBe("failed-migration");
  });

  it("reports incompatible/missing-table when expected tables are absent", () => {
    const path = join(dir, "history.db");
    makeSqliteDb(path, "history", { tables: [] });
    const result = inspectStore("history", { kind: "file", path }, deps);
    expect(result.state).toBe("incompatible");
    expect(result.mismatch).toBe("missing-table");
  });

  it("reports unknown when _sqlx_migrations is absent", () => {
    const path = join(dir, "history.db");
    makeSqliteDb(path, "history", { noMigrationsTable: true });
    const result = inspectStore("history", { kind: "file", path }, deps);
    expect(result.state).toBe("unknown");
    expect(result.mismatch).toBe("missing-migrations-table");
    expect(result.writeCompatible).toBe(false);
  });
});

describe("verifyPinnedSchema", () => {
  it("reads a real database through the reader seam", () => {
    const path = join(dir, "meta.db");
    makeSqliteDb(path, "meta");
    const db = openReadOnlySqlite(path);
    try {
      const verdict = verifyPinnedSchema("meta", db);
      expect(verdict.state).toBe("compatible");
      expect(verdict.schemaVersion).toBe(20260203030924);
    } finally {
      db.close();
    }
  });
});
