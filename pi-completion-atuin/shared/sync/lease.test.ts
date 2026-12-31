import { describe, expect, it } from "vitest";

import { acquireSyncLease, type SyncLeaseDeps } from "./lease";

function memDeps(overrides: Partial<SyncLeaseDeps> = {}): {
  deps: SyncLeaseDeps;
  files: Map<string, string>;
} {
  const files = new Map<string, string>();
  let counter = 0;
  const deps: SyncLeaseDeps = {
    exists: (path) => files.has(path),
    readFile: (path) => files.get(path),
    writeFileExclusive: (path, data) => {
      if (files.has(path)) {
        throw Object.assign(new Error("exists"), { code: "EEXIST" });
      }
      files.set(path, data);
    },
    removeFile: (path) => {
      files.delete(path);
    },
    pidAlive: () => false,
    now: () => new Date("2025-01-01T00:00:00Z"),
    token: () => `tok-${(counter += 1)}`,
    ...overrides,
  };
  return { deps, files };
}

const PATH = "/data/lease.json";

describe("acquireSyncLease", () => {
  it("creates the lease file and releases it", () => {
    const { deps, files } = memDeps();
    const lease = acquireSyncLease(PATH, deps);
    expect(lease).toBeDefined();
    expect(files.has(PATH)).toBe(true);
    const info = JSON.parse(files.get(PATH)!) as { token: string; pid: number };
    expect(info.token).toBe(lease!.info.token);
    lease!.release();
    expect(files.has(PATH)).toBe(false);
  });

  it("returns undefined while a live process holds the lease", () => {
    const { deps, files } = memDeps({ pidAlive: () => true });
    files.set(
      PATH,
      JSON.stringify({ pid: 1234, token: "other", acquiredAt: "" }),
    );
    expect(acquireSyncLease(PATH, deps)).toBeUndefined();
    expect(JSON.parse(files.get(PATH)!).token).toBe("other");
  });

  it("reclaims a lease whose holder pid is dead", () => {
    const { deps, files } = memDeps({ pidAlive: () => false });
    files.set(
      PATH,
      JSON.stringify({ pid: 1234, token: "stale", acquiredAt: "" }),
    );
    const lease = acquireSyncLease(PATH, deps);
    expect(lease).toBeDefined();
    expect(JSON.parse(files.get(PATH)!).token).toBe(lease!.info.token);
  });

  it("reclaims a corrupt lease file", () => {
    const { deps, files } = memDeps();
    files.set(PATH, "not json{{{");
    expect(acquireSyncLease(PATH, deps)).toBeDefined();
  });

  it("release never removes a lease owned by someone else", () => {
    const { deps, files } = memDeps();
    const lease = acquireSyncLease(PATH, deps)!;
    // Simulate theft: another process recreated the file.
    files.set(
      PATH,
      JSON.stringify({ pid: 1, token: "theirs", acquiredAt: "" }),
    );
    lease.release();
    expect(JSON.parse(files.get(PATH)!).token).toBe("theirs");
  });
});
