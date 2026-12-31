import { basename, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type {
  AtuinHistoryStore,
  HistoryEntry,
  HistoryStoreOpenResult,
} from "../history/types";
import type { CompletionServiceDeps } from "../completion/service";
import { createPickerService } from "./service";

const HISTORY_DB = join("/home/u", ".atuin", "data", "history.db");

function configOnlyExists(path: string): boolean {
  return basename(path) === "config.toml";
}

function makeDeps(overrides: Partial<CompletionServiceDeps> = {}) {
  const deps: CompletionServiceDeps = {
    env: {},
    homeDir: "/home/u",
    cwd: "/work/project",
    hostname: "testhost",
    exists: () => false,
    isFile: () => false,
    readText: () => undefined,
    canonicalize: (path) => path,
    ...overrides,
  };
  return deps;
}

function entry(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id: "e1",
    timestampNs: 1_700_000_000_000_000_000n,
    durationNs: 1n,
    exit: 0,
    command: "git status",
    cwd: "/work/project",
    session: "s1",
    hostname: "testhost:u",
    author: "u",
    ...overrides,
  };
}

function fakeStore(entries: HistoryEntry[] = []): AtuinHistoryStore {
  return {
    path: HISTORY_DB,
    countEntries: () => entries.length,
    queryEntries: () => [],
    iterateEntries: vi.fn(function* () {
      yield* entries;
    }),
    queryCommandStats: () => [],
    rankCommands: () => [],
    close: vi.fn(),
  };
}

function openOk(store: AtuinHistoryStore): () => HistoryStoreOpenResult {
  return () => ({ ok: true, store });
}

describe("createPickerService", () => {
  it("is unavailable for the cli backend without touching the store", () => {
    const openStore = vi.fn();
    const service = createPickerService({
      backend: "cli",
      deps: makeDeps({ openStore }),
    });
    expect(service.status).toBe("unavailable");
    expect(service.detail).toContain("cli");
    expect(openStore).not.toHaveBeenCalled();
  });

  it("is unavailable when db_path is not a file location", () => {
    const service = createPickerService({
      backend: "auto",
      deps: makeDeps({
        exists: configOnlyExists,
        readText: (path) =>
          path.endsWith("config.toml") ? 'db_path = ":memory:"' : undefined,
      }),
    });
    expect(service.status).toBe("unavailable");
    expect(service.detail).toContain("memory");
  });

  it("is unavailable when the store fails pinned-schema verification", () => {
    const service = createPickerService({
      backend: "direct",
      deps: makeDeps({
        openStore: () => ({
          ok: false,
          unavailable: { state: "incompatible", detail: "schema mismatch" },
        }),
      }),
    });
    expect(service.status).toBe("unavailable");
    expect(service.detail).toContain("incompatible");
  });

  it("opens a session with corpus rows and a working searcher", async () => {
    const store = fakeStore([
      entry({ id: "a", command: "git status" }),
      entry({ id: "b", command: "npm test" }),
    ]);
    const openStore = vi.fn(openOk(store));
    const service = createPickerService({
      backend: "auto",
      deps: makeDeps({ openStore }),
    });
    expect(service.status).toBe("ready");
    expect(openStore).toHaveBeenCalledWith(HISTORY_DB);

    const session = await service.open();
    expect(session).not.toBeNull();
    expect(session!.corpus.ids).toHaveLength(2);
    expect(session!.homeDir).toBe("/home/u");
    await expect(session!.searcher.find("git")).resolves.toEqual(["a"]);

    service.close();
    expect(store.close).toHaveBeenCalledOnce();
  });

  it("caches the session — repeat opens never rescan the store", async () => {
    const store = fakeStore([entry()]);
    const service = createPickerService({
      backend: "auto",
      deps: makeDeps({ openStore: openOk(store) }),
    });
    const first = await service.open();
    const second = await service.open();
    expect(second).toBe(first);
    expect(store.iterateEntries).toHaveBeenCalledTimes(1);
    service.close();
  });

  it("returns null for an already-aborted scan and allows a retry", async () => {
    const store = fakeStore([entry()]);
    const service = createPickerService({
      backend: "auto",
      deps: makeDeps({ openStore: openOk(store) }),
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      service.open({ signal: controller.signal }),
    ).resolves.toBeNull();
    // The cancelled scan is not cached: a fresh open succeeds.
    const session = await service.open();
    expect(session).not.toBeNull();
    service.close();
  });

  it("returns null from open when unavailable", async () => {
    const service = createPickerService({
      backend: "cli",
      deps: makeDeps(),
    });
    await expect(service.open()).resolves.toBeNull();
  });
});
