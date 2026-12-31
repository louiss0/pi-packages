/**
 * Machine-wide sync lease scoped to the Atuin data directory.
 *
 * The spec requires that concurrent automatic syncs skip quietly and that a
 * manual `/atuin:sync` reports sync already in progress. Upstream has no
 * equivalent (its daemon is the only sync driver), so this is an
 * extension-owned lock file inside the data dir: any Atuin-speaking process
 * on this machine — another Pi instance, a future daemon — contends on the
 * same file.
 *
 * The file holds `{pid, acquiredAt, token}`. Acquisition is an atomic
 * exclusive create; an existing file is treated as held only while its
 * recorded pid is alive, so a crashed holder's lease is reclaimed. Release
 * removes the file only when the stored token matches, so a holder never
 * deletes a lease it no longer owns.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Lease file name inside the Atuin data directory. */
export const SYNC_LEASE_FILENAME = "pi-completion-atuin.sync-lease.json";

export interface SyncLeaseInfo {
  pid: number;
  acquiredAt: string;
  token: string;
}

export interface SyncLeaseDeps {
  exists(path: string): boolean;
  readFile(path: string): string | undefined;
  /** Exclusive-create write; must throw an error with `code === "EEXIST"`. */
  writeFileExclusive(path: string, data: string): void;
  removeFile(path: string): void;
  /** Whether `pid` names a live process on this machine. */
  pidAlive(pid: number): boolean;
  now(): Date;
  /** Random lease token (hex). */
  token(): string;
}

export interface SyncLease {
  readonly path: string;
  readonly info: SyncLeaseInfo;
  /** Remove the lease file when we still own it. Best-effort, idempotent. */
  release(): void;
}

const MAX_ACQUIRE_ATTEMPTS = 3;

function parseLeaseInfo(raw: string | undefined): SyncLeaseInfo | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const pid = parsed["pid"];
    const token = parsed["token"];
    if (
      typeof pid !== "number" ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      typeof token !== "string" ||
      token === ""
    ) {
      return undefined;
    }
    return {
      pid,
      acquiredAt:
        typeof parsed["acquiredAt"] === "string" ? parsed["acquiredAt"] : "",
      token,
    };
  } catch {
    return undefined;
  }
}

function isExistsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "EEXIST"
  );
}

/** Default pid liveness probe: signal 0 checks existence without signalling. */
export function defaultPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    // EPERM means the process exists but is not ours to signal.
    return code === "EPERM";
  }
}

/**
 * Try to acquire the lease at `path`. Returns the held lease, or `undefined`
 * when another live process holds it (or acquisition could not complete —
 * callers treat both as "sync in progress elsewhere"). Non-EEXIST write
 * failures propagate as operational errors.
 */
export function acquireSyncLease(
  path: string,
  deps: SyncLeaseDeps,
): SyncLease | undefined {
  const token = deps.token();
  const info: SyncLeaseInfo = {
    pid: process.pid,
    acquiredAt: deps.now().toISOString(),
    token,
  };
  const payload = JSON.stringify(info);

  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
    try {
      deps.writeFileExclusive(path, payload);
      return {
        path,
        info,
        release() {
          // Remove only our own lease: a stolen-then-recreated file carries
          // a different token and must be left alone.
          const current = parseLeaseInfo(deps.readFile(path));
          if (current !== undefined && current.token === token) {
            try {
              deps.removeFile(path);
            } catch {
              // Best-effort: a leftover file is reclaimed via pid liveness.
            }
          }
        },
      };
    } catch (error) {
      if (!isExistsError(error)) throw error;
    }

    // The file exists: held by a live process, or stale.
    const existing = parseLeaseInfo(deps.readFile(path));
    if (existing !== undefined && deps.pidAlive(existing.pid)) {
      return undefined;
    }
    // Missing/corrupt file or dead holder — reclaim and retry the create.
    if (deps.exists(path)) {
      try {
        deps.removeFile(path);
      } catch {
        // Another process may have removed it first; the retry decides.
      }
    }
  }
  return undefined;
}

/** Lease path inside the Atuin data directory. */
export function syncLeasePath(dataDir: string): string {
  return join(dataDir, SYNC_LEASE_FILENAME);
}

/** Real host dependencies for `acquireSyncLease`. */
export function createNodeSyncLeaseDeps(
  overrides?: Partial<SyncLeaseDeps>,
): SyncLeaseDeps {
  return {
    exists: (path) => existsSync(path),
    readFile: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return undefined;
      }
    },
    writeFileExclusive: (path, data) => {
      writeFileSync(path, data, { flag: "wx" });
    },
    removeFile: (path) => {
      rmSync(path, { force: true });
    },
    pidAlive: defaultPidAlive,
    now: () => new Date(),
    token: () => randomBytes(16).toString("hex"),
    ...overrides,
  };
}
