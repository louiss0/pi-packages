import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DatabaseSync } from "node:sqlite";

import { PINNED_SCHEMA } from "./schema";
import {
  createNodeMetaDeps,
  deleteSessions,
  META_KEY_HUB_SESSION,
  META_KEY_HUB_USER_ID,
  META_KEY_SESSION,
  META_KEY_SYNC_TURNED_OFF,
  MetaStoreError,
  openMetaStore,
  restoreAuthState,
  saveHubSessionToken,
  saveSessionToken,
  snapshotAuthState,
} from "./meta";

let dir: string;
let metaPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-meta-test-"));
  metaPath = join(dir, "meta.db");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function open() {
  return openMetaStore(metaPath, createNodeMetaDeps());
}

describe("openMetaStore", () => {
  it("creates a missing meta.db with the pinned schema and migration row", () => {
    const db = open();
    try {
      // Round-trip a key to prove the table works.
      db.set("probe", "value");
      expect(db.get("probe")).toBe("value");
    } finally {
      db.close();
    }

    // Verify the file now satisfies the pinned schema check.
    const check = new DatabaseSync(metaPath, { readOnly: true });
    try {
      const tables = check
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
        )
        .all() as { name: string }[];
      expect(tables.map((t) => t.name)).toContain("meta");
      expect(tables.map((t) => t.name)).toContain("_sqlx_migrations");
      const mig = PINNED_SCHEMA.meta.migrations[0];
      const row = check
        .prepare("SELECT version, success FROM _sqlx_migrations")
        .get() as { version: number; success: number };
      expect(Number(row.version)).toBe(mig?.version);
      expect(row.success).toBe(1);
    } finally {
      check.close();
    }
  });

  it("reopens an existing compatible meta.db without changes", () => {
    const first = open();
    first.set("k", "v1");
    first.close();

    const second = open();
    try {
      expect(second.get("k")).toBe("v1");
      second.set("k", "v2");
      expect(second.get("k")).toBe("v2");
    } finally {
      second.close();
    }
  });

  it("refuses to write to a meta.db with a divergent schema", () => {
    // Build a meta.db whose _sqlx_migrations has an unexpected version.
    const db = new DatabaseSync(metaPath);
    db.exec(`CREATE TABLE _sqlx_migrations (
      version BIGINT PRIMARY KEY, description TEXT NOT NULL,
      installed_on TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      success BOOLEAN NOT NULL, checksum BLOB NOT NULL,
      execution_time BIGINT NOT NULL)`);
    db.prepare(
      "INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time) VALUES (999, 'x', 1, ?, 0)",
    ).run(Buffer.alloc(48));
    db.exec("CREATE TABLE meta (key text primary key, value text)");
    db.close();

    expect(() => open()).toThrowError(MetaStoreError);
    try {
      open();
    } catch (error) {
      expect((error as MetaStoreError).code).toBe("meta.incompatible");
    }
  });

  it("throws meta.unreadable for a non-SQLite file", () => {
    writeFileSync(metaPath, "this is not sqlite");
    try {
      open();
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MetaStoreError);
      expect((error as MetaStoreError).code).toBe("meta.unreadable");
    }
  });
});

describe("MetaDb kv", () => {
  it("set overwrites and get returns undefined for missing keys", () => {
    const db = open();
    try {
      expect(db.get("absent")).toBeUndefined();
      db.set("a", "1");
      db.set("a", "2");
      expect(db.get("a")).toBe("2");
      db.del("a");
      expect(db.get("a")).toBeUndefined();
    } finally {
      db.close();
    }
  });
});

describe("session helpers", () => {
  it("saveSessionToken stores session and clears sync_turned_off atomically", () => {
    const db = open();
    try {
      db.set(META_KEY_SYNC_TURNED_OFF, "true");
      saveSessionToken(db, "tok-123");
      expect(db.get(META_KEY_SESSION)).toBe("tok-123");
      expect(db.get(META_KEY_SYNC_TURNED_OFF)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("snapshotAuthState captures auth keys and restoreAuthState rolls back", () => {
    const db = open();
    try {
      db.set(META_KEY_HUB_SESSION, "hub-tok");
      db.set(META_KEY_HUB_USER_ID, "user-1");
      const before = snapshotAuthState(db);
      expect(before[META_KEY_HUB_SESSION]).toBe("hub-tok");
      expect(before[META_KEY_SESSION]).toBeUndefined();

      // Simulate login: session written, sync_turned_off cleared.
      db.set(META_KEY_SESSION, "new-session");
      db.del(META_KEY_SYNC_TURNED_OFF);

      restoreAuthState(db, before);
      expect(db.get(META_KEY_SESSION)).toBeUndefined();
      expect(db.get(META_KEY_HUB_SESSION)).toBe("hub-tok");
      expect(db.get(META_KEY_HUB_USER_ID)).toBe("user-1");
    } finally {
      db.close();
    }
  });

  it("restoreAuthState restores a previously-present sync_turned_off", () => {
    const db = open();
    try {
      db.set(META_KEY_SYNC_TURNED_OFF, "true");
      const before = snapshotAuthState(db);
      db.del(META_KEY_SYNC_TURNED_OFF);
      expect(db.get(META_KEY_SYNC_TURNED_OFF)).toBeUndefined();
      restoreAuthState(db, before);
      expect(db.get(META_KEY_SYNC_TURNED_OFF)).toBe("true");
    } finally {
      db.close();
    }
  });

  it("saveHubSessionToken stores hub session + user id and clears sync_turned_off", () => {
    const db = open();
    try {
      db.set(META_KEY_SESSION, "cli-tok");
      db.set(META_KEY_SYNC_TURNED_OFF, "true");
      saveHubSessionToken(db, "atapi_tok", "user-42");
      expect(db.get(META_KEY_HUB_SESSION)).toBe("atapi_tok");
      expect(db.get(META_KEY_HUB_USER_ID)).toBe("user-42");
      expect(db.get(META_KEY_SYNC_TURNED_OFF)).toBeUndefined();
      // The CLI session slot is untouched (upstream keeps it for upgrades).
      expect(db.get(META_KEY_SESSION)).toBe("cli-tok");
    } finally {
      db.close();
    }
  });

  it("saveHubSessionToken without a user id clears hub_user_id", () => {
    const db = open();
    try {
      db.set(META_KEY_HUB_USER_ID, "stale-user");
      saveHubSessionToken(db, "atapi_tok", undefined);
      expect(db.get(META_KEY_HUB_SESSION)).toBe("atapi_tok");
      expect(db.get(META_KEY_HUB_USER_ID)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("deleteSessions removes session and hub session keys", () => {
    const db = open();
    try {
      db.set(META_KEY_SESSION, "s");
      db.set(META_KEY_HUB_SESSION, "h");
      db.set(META_KEY_HUB_USER_ID, "u");
      db.set(META_KEY_SYNC_TURNED_OFF, "true");
      deleteSessions(db);
      expect(db.get(META_KEY_SESSION)).toBeUndefined();
      expect(db.get(META_KEY_HUB_SESSION)).toBeUndefined();
      expect(db.get(META_KEY_HUB_USER_ID)).toBeUndefined();
      // sync_turned_off is untouched by delete_sessions upstream.
      expect(db.get(META_KEY_SYNC_TURNED_OFF)).toBe("true");
    } finally {
      db.close();
    }
  });
});

describe("sync time (last_sync_time)", () => {
  it("lastSyncTimeMs is epoch when unset and tracks saveSyncTime", async () => {
    const { lastSyncTimeMs, saveSyncTime, KEY_LAST_SYNC } = await import(
      "./meta"
    );
    const db = open();
    try {
      expect(lastSyncTimeMs(db)).toBe(0);
      const now = new Date("2025-06-01T12:00:00.123Z");
      saveSyncTime(db, now);
      expect(lastSyncTimeMs(db)).toBe(now.getTime());
      expect(db.get(KEY_LAST_SYNC)).toBe(now.toISOString());
    } finally {
      db.close();
    }
  });

  it("parseRfc3339Ms handles fractional seconds and rejects garbage", async () => {
    const { parseRfc3339Ms } = await import("./meta");
    expect(parseRfc3339Ms("2025-01-01T00:00:00Z")).toBe(1_735_689_600_000);
    expect(parseRfc3339Ms("2025-01-01T00:00:00.5Z")).toBe(1_735_689_600_500);
    expect(parseRfc3339Ms("not a date")).toBeUndefined();
  });
});
