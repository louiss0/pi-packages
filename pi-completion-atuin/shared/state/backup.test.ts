import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureInitialBackup, type BackupDeps } from "./backup";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atuin-backup-test-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function memDeps() {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>();
  const deps: BackupDeps = {
    exists: (path) => files.has(path) || dirs.has(path),
    readBytes: (path) => files.get(path),
    makeDir: (path) => {
      dirs.add(path);
    },
    writeBytes: (path, data) => {
      files.set(path, data);
    },
  };
  return { deps, files, dirs };
}

describe("ensureInitialBackup", () => {
  it("does nothing when no source files exist", () => {
    const { deps, files } = memDeps();
    const result = ensureInitialBackup({
      dataDir: join(dir, "data"),
      files: [{ role: "config", path: join(dir, "missing.toml") }],
      deps,
    });
    expect(result.backedUp).toBe(false);
    // No marker written — a later write re-evaluates.
    expect(files.size).toBe(0);
  });

  it("copies existing files, writes manifest, then the COMPLETE marker", () => {
    const { deps, files } = memDeps();
    const dataDir = join(dir, "data");
    const cfg = join(dir, "config.toml");
    const key = join(dataDir, "key");
    const meta = join(dataDir, "meta.db");
    files.set(cfg, new TextEncoder().encode("cfg"));
    files.set(key, new TextEncoder().encode("key"));
    files.set(`${meta}-wal`, new TextEncoder().encode("wal"));

    const result = ensureInitialBackup({
      dataDir,
      files: [
        { role: "config", path: cfg },
        { role: "key", path: key },
        { role: "meta", path: meta },
      ],
      deps,
    });

    expect(result.backedUp).toBe(true);
    expect(result.files).toBe(2); // config + key; meta.db itself absent
    const backupDir = join(dataDir, ".pi-completion-atuin-backup");
    expect(files.has(join(backupDir, "config.toml"))).toBe(true);
    expect(files.has(join(backupDir, "key"))).toBe(true);
    expect(files.has(join(backupDir, "meta.db-wal"))).toBe(true);
    expect(files.has(join(backupDir, "COMPLETE"))).toBe(true);
    const manifest = JSON.parse(
      new TextDecoder().decode(files.get(join(backupDir, "manifest.json"))),
    ) as { sources: { role: string }[] };
    expect(manifest.sources.map((s) => s.role).sort()).toEqual([
      "config",
      "key",
    ]);
  });

  it("is idempotent via the COMPLETE marker", () => {
    const { deps, files } = memDeps();
    const dataDir = join(dir, "data");
    const cfg = join(dir, "config.toml");
    files.set(cfg, new TextEncoder().encode("cfg"));

    const first = ensureInitialBackup({
      dataDir,
      files: [{ role: "config", path: cfg }],
      deps,
    });
    expect(first.backedUp).toBe(true);
    const sizeAfterFirst = files.size;

    // Second call: marker present → no new writes even though files changed.
    files.set(cfg, new TextEncoder().encode("changed"));
    const second = ensureInitialBackup({
      dataDir,
      files: [{ role: "config", path: cfg }],
      deps,
    });
    expect(second.backedUp).toBe(false);
    expect(files.size).toBe(sizeAfterFirst);
  });

  it("disambiguates same-basename sources by role", () => {
    const { deps, files } = memDeps();
    const dataDir = join(dir, "data");
    files.set(join(dir, "a", "store.db"), new TextEncoder().encode("a"));
    files.set(join(dir, "b", "store.db"), new TextEncoder().encode("b"));

    const result = ensureInitialBackup({
      dataDir,
      files: [
        { role: "history", path: join(dir, "a", "store.db") },
        { role: "records", path: join(dir, "b", "store.db") },
      ],
      deps,
    });
    expect(result.backedUp).toBe(true);
    const backupDir = join(dataDir, ".pi-completion-atuin-backup");
    const names = [...files.keys()].filter((k) => k.startsWith(backupDir));
    // First source keeps the plain basename; the second is role-prefixed.
    expect(names.some((n) => n.endsWith("store.db"))).toBe(true);
    expect(names.some((n) => n.endsWith("records-store.db"))).toBe(true);
    expect(new Set(names).size).toBe(names.length);
  });
});
