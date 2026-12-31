import { basename, join, resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type {
  AtuinHistoryStore,
  HistoryStoreOpenResult,
  RankedCommand,
} from "../history/types";
import { createCompletionService, type CompletionServiceDeps } from "./service";

// `inspectConfig` joins data-dir segments with `node:path`, so the effective
// db path uses the host separator — compute the expectation the same way.
const HISTORY_DB = join("/home/u", ".atuin", "data", "history.db");

/** `exists` probe that exposes only the effective `config.toml`. */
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

function rankedCommand(command: string): RankedCommand {
  return {
    command,
    representative: {
      id: "r1",
      timestampNs: 1_700_000_000_000_000_000n,
      durationNs: 1n,
      exit: 0,
      command,
      cwd: "/work/project",
      session: "s",
      hostname: "testhost:u",
      author: "u",
    },
    runs: 1,
    lastTimestampNs: 1_700_000_000_000_000_000n,
    cwdRuns: 1,
    score: 10,
  };
}

function fakeStore(ranked: RankedCommand[] = []): AtuinHistoryStore {
  return {
    path: HISTORY_DB,
    countEntries: () => 0,
    queryEntries: () => [],
    iterateEntries: () => [],
    queryCommandStats: () => [],
    rankCommands: vi.fn(() => ranked),
    close: vi.fn(),
  };
}

function openOk(store: AtuinHistoryStore): () => HistoryStoreOpenResult {
  return () => ({ ok: true, store });
}

describe("createCompletionService", () => {
  it("is unavailable for the cli backend without touching the filesystem", () => {
    const openStore = vi.fn();
    const service = createCompletionService({
      backend: "cli",
      deps: makeDeps({ openStore }),
    });
    expect(service.status).toBe("unavailable");
    expect(service.detail).toContain("cli");
    expect(service.suggest("git")).toEqual([]);
    expect(openStore).not.toHaveBeenCalled();
    service.close();
  });

  it("is unavailable when db_path is not a file location", () => {
    const service = createCompletionService({
      backend: "auto",
      deps: makeDeps({
        exists: configOnlyExists,
        readText: (path) =>
          path.endsWith("config.toml") ? 'db_path = ":memory:"' : undefined,
      }),
    });
    expect(service.status).toBe("unavailable");
    expect(service.detail).toContain("memory");
    expect(service.suggest("git")).toEqual([]);
  });

  it("is unavailable when the store fails pinned-schema verification", () => {
    const service = createCompletionService({
      backend: "direct",
      deps: makeDeps({
        openStore: () => ({
          ok: false,
          unavailable: {
            state: "incompatible",
            detail: "schema mismatch",
          },
        }),
      }),
    });
    expect(service.status).toBe("unavailable");
    expect(service.detail).toContain("incompatible");
  });

  it("opens the effective history.db path and ranks per call", () => {
    const store = fakeStore([rankedCommand("git checkout main")]);
    const openStore = vi.fn(openOk(store));
    const service = createCompletionService({
      backend: "auto",
      deps: makeDeps({ openStore }),
    });
    expect(service.status).toBe("ready");
    expect(openStore).toHaveBeenCalledWith(HISTORY_DB);

    const ranked = service.suggest("git ch", {
      limit: 10,
      excludeAllFailed: true,
    });
    expect(ranked.map((r) => r.command)).toEqual(["git checkout main"]);
    expect(store.rankCommands).toHaveBeenCalledWith(
      expect.objectContaining({
        prefix: "git ch",
        limit: 10,
        excludeAllFailed: true,
      }),
    );

    service.close();
    expect(store.close).toHaveBeenCalledOnce();
  });

  it("reuses one session id and resolved context across calls", () => {
    const store = fakeStore();
    const service = createCompletionService({
      backend: "auto",
      deps: makeDeps({
        env: { ATUIN_SESSION: "sess-fixed" },
        openStore: openOk(store),
      }),
    });
    service.suggest("a");
    service.suggest("ab");
    const calls = vi.mocked(store.rankCommands).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]![0].context.session).toBe("sess-fixed");
    expect(calls[1]![0].context.session).toBe("sess-fixed");
    expect(calls[0]![0].context.host).toBe("testhost");
    expect(calls[0]![0].modes).toEqual(["global"]);
  });

  it("surfaces ignored filter_mode values for the entrypoint warning", () => {
    const store = fakeStore();
    const service = createCompletionService({
      backend: "auto",
      deps: makeDeps({
        exists: configOnlyExists,
        readText: (path) =>
          path.endsWith("config.toml") ? 'filter_mode = "bogus"' : undefined,
        openStore: openOk(store),
      }),
    });
    expect(service.status).toBe("ready");
    expect(service.ignoredFilterModes).toEqual(["bogus"]);
    // The bogus filter_mode is dropped; global remains the effective mode.
    service.suggest("x");
    const query = vi.mocked(store.rankCommands).mock.calls[0]![0];
    expect(query.modes).toEqual(["global"]);
  });

  it("honours configured filter_mode and search.filters", () => {
    const store = fakeStore();
    const service = createCompletionService({
      backend: "auto",
      deps: makeDeps({
        exists: configOnlyExists,
        readText: (path) =>
          path.endsWith("config.toml")
            ? [
                'filter_mode = "directory"',
                "",
                "[search]",
                'filters = ["workspace", "directory"]',
              ].join("\n")
            : undefined,
        openStore: openOk(store),
      }),
    });
    service.suggest("x");
    const query = vi.mocked(store.rankCommands).mock.calls[0]![0];
    expect(query.modes).toEqual(["directory"]);
    expect(query.frecencyMultipliers).toEqual({
      recency: 1,
      frequency: 1,
      frecency: 1,
    });
  });

  it("detects a VCS root for workspace-mode scoping", () => {
    const store = fakeStore();
    // `findVcsRoot` resolves `cwd` through `node:path` first, so fixture
    // paths must be compared in resolved form (drive letter on Windows).
    const projectDir = resolve("/work/project");
    const service = createCompletionService({
      backend: "auto",
      deps: makeDeps({
        // <project>/.git exists as a directory → vcsRoot = project dir.
        exists: (path) => path === join(projectDir, ".git"),
        isFile: () => false,
        openStore: openOk(store),
      }),
    });
    service.suggest("x");
    const query = vi.mocked(store.rankCommands).mock.calls[0]![0];
    expect(query.context.vcsRoot).toBe(projectDir);
    expect(query.context.cwd).toBe("/work/project");
  });
});
