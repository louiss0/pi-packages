/**
 * One-time owner-only backup of pre-existing Atuin state before the
 * extension performs its first mutating write (config edit, key file,
 * meta.db session, records). Mirrors the storage-safety rule in the spec:
 * never let a first write be unrecoverable.
 *
 * Layout: `<dataDir>/.pi-completion-atuin-backup/` holds byte copies of each
 * existing source file plus `manifest.json` and a `COMPLETE` marker written
 * last. The marker's presence short-circuits later calls, so the check is
 * effectively free after the first backup. If no source file exists yet the
 * marker is *not* written — the next mutating write re-checks, which keeps
 * the guarantee "pre-existing state was backed up" honest.
 *
 * SQLite sidecar files (`-wal`, `-shm`, `-journal`) are copied alongside
 * their main file when present so the backup reflects the newest committed
 * pages.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

export const BACKUP_DIR_NAME = ".pi-completion-atuin-backup";
const COMPLETE_MARKER = "COMPLETE";
const MANIFEST_NAME = "manifest.json";
const SQLITE_SIDECARS = ["-wal", "-shm", "-journal"] as const;

export interface BackupSourceFile {
  /** Logical role for the manifest (`config`, `key`, `meta`, …). */
  role: string;
  path: string;
}

export interface BackupDeps {
  exists(path: string): boolean;
  readBytes(path: string): Uint8Array | undefined;
  /** Create a directory recursively with owner-only permissions. */
  makeDir(path: string): void;
  /** Write bytes directly to `path` (no temp copy) with owner-only mode. */
  writeBytes(path: string, data: Uint8Array): void;
}

export interface BackupResult {
  /** True when this call actually copied files. */
  backedUp: boolean;
  /** Backup directory when `backedUp`. */
  dir?: string;
  /** Number of source files copied (excluding sidecars). */
  files?: number;
}

function backupDirFor(dataDir: string): string {
  return join(dataDir, BACKUP_DIR_NAME);
}

function uniqueName(used: Set<string>, role: string, path: string): string {
  const base = basename(path);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  const fallback = `${role}-${base}`;
  used.add(fallback);
  return fallback;
}

/**
 * Ensure the one-time backup exists. Idempotent via the `COMPLETE` marker.
 * Throws on IO failure — a failed backup must abort the mutation, not be
 * silently skipped.
 */
export function ensureInitialBackup(input: {
  dataDir: string;
  files: readonly BackupSourceFile[];
  deps: BackupDeps;
}): BackupResult {
  const { dataDir, files, deps } = input;
  const backupDir = backupDirFor(dataDir);
  const markerPath = join(backupDir, COMPLETE_MARKER);

  if (deps.exists(markerPath)) {
    return { backedUp: false };
  }

  // Gather existing sources (main file + sqlite sidecars), reading bytes
  // once so the copy cannot observe a different file than was scanned.
  const copies: { source: string; target: string; bytes: Uint8Array }[] = [];
  const usedNames = new Set<string>();
  const manifestSources: {
    role: string;
    source: string;
    backup: string;
  }[] = [];

  for (const file of files) {
    const candidates = [file.path];
    for (const sidecar of SQLITE_SIDECARS) {
      candidates.push(`${file.path}${sidecar}`);
    }
    const present = candidates
      .map((source) => ({ source, bytes: deps.readBytes(source) }))
      .filter(
        (entry): entry is { source: string; bytes: Uint8Array } =>
          entry.bytes !== undefined,
      );
    if (present.length === 0) continue;

    const base = uniqueName(usedNames, file.role, file.path);
    for (const entry of present) {
      const suffix = entry.source.slice(file.path.length);
      copies.push({
        source: entry.source,
        target: `${base}${suffix}`,
        bytes: entry.bytes,
      });
      if (entry.source === file.path) {
        manifestSources.push({
          role: file.role,
          source: entry.source,
          backup: `${base}${suffix}`,
        });
      }
    }
  }

  if (copies.length === 0) {
    // Nothing pre-exists to protect; leave the marker absent so a later
    // write re-evaluates (e.g. the user installs Atuin state in between).
    return { backedUp: false };
  }

  deps.makeDir(backupDir);
  for (const copy of copies) {
    deps.writeBytes(join(backupDir, copy.target), copy.bytes);
  }

  const manifest = {
    format: 1,
    createdBy: "pi-completion-atuin",
    sources: manifestSources,
  };
  deps.writeBytes(
    join(backupDir, MANIFEST_NAME),
    new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`),
  );
  // Marker last: a crash mid-copy leaves the backup incomplete and the next
  // mutating write will redo it.
  deps.writeBytes(markerPath, new TextEncoder().encode("complete\n"));

  return {
    backedUp: true,
    dir: backupDir,
    files: manifestSources.length,
  };
}

// ---------------------------------------------------------------------------
// Production deps
// ---------------------------------------------------------------------------

function ownerOnlyMode(): number {
  // 0o700 dirs / 0o600 files where the platform honors modes (POSIX); on
  // Windows these are best-effort no-ops, which still avoids temp-file
  // windows because writes go straight to the destination.
  return 0o600;
}

/** Real host dependencies for `ensureInitialBackup`. */
export function createNodeBackupDeps(
  overrides?: Partial<BackupDeps>,
): BackupDeps {
  return {
    exists: (path) => existsSync(path),
    readBytes: (path) => {
      try {
        return readFileSync(path);
      } catch {
        return undefined;
      }
    },
    makeDir: (path) => {
      mkdirSync(path, { recursive: true, mode: 0o700 });
    },
    writeBytes: (path, data) => {
      writeFileSync(path, data, { mode: ownerOnlyMode() });
    },
    ...overrides,
  };
}
