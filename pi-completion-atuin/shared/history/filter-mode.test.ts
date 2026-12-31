import { describe, expect, it } from "vitest";

import { parseFilterMode, resolveDefaultFilterMode } from "./filter-mode";

describe("parseFilterMode", () => {
  it("accepts every pinned mode spelling", () => {
    for (const mode of [
      "global",
      "host",
      "session",
      "directory",
      "workspace",
      "session-preload",
    ]) {
      expect(parseFilterMode(mode)).toBe(mode);
    }
  });

  it("rejects unknown and differently-cased values", () => {
    expect(parseFilterMode("Global")).toBeUndefined();
    expect(parseFilterMode("session_preload")).toBeUndefined();
    expect(parseFilterMode("")).toBeUndefined();
    expect(parseFilterMode("cwd")).toBeUndefined();
  });
});

describe("resolveDefaultFilterMode", () => {
  const all = [
    "global",
    "host",
    "session",
    "session-preload",
    "workspace",
    "directory",
  ] as const;

  it("returns filter_mode when it is a member of search.filters", () => {
    expect(
      resolveDefaultFilterMode({
        filterMode: "directory",
        filters: all,
        workspaces: true,
        hasVcsRoot: false,
      }),
    ).toBe("directory");
  });

  it("ignores filter_mode when it is not in search.filters", () => {
    expect(
      resolveDefaultFilterMode({
        filterMode: "host",
        filters: ["session", "directory"],
        workspaces: true,
        hasVcsRoot: false,
      }),
    ).toBe("session");
  });

  it("falls back to the first eligible filter when filter_mode is unset", () => {
    expect(
      resolveDefaultFilterMode({
        filters: all,
        workspaces: true,
        hasVcsRoot: true,
      }),
    ).toBe("global");
    expect(
      resolveDefaultFilterMode({
        filters: ["host", "session"],
        workspaces: true,
        hasVcsRoot: false,
      }),
    ).toBe("host");
  });

  it("skips workspace outside a VCS repo or when workspaces is disabled", () => {
    const filters = ["workspace", "directory"] as const;
    expect(
      resolveDefaultFilterMode({
        filters,
        workspaces: true,
        hasVcsRoot: false,
      }),
    ).toBe("directory");
    expect(
      resolveDefaultFilterMode({
        filters,
        workspaces: false,
        hasVcsRoot: true,
      }),
    ).toBe("directory");
    expect(
      resolveDefaultFilterMode({
        filters,
        workspaces: true,
        hasVcsRoot: true,
      }),
    ).toBe("workspace");
  });

  it("returns global for an empty or workspace-only filter list", () => {
    expect(
      resolveDefaultFilterMode({
        filters: [],
        workspaces: true,
        hasVcsRoot: true,
      }),
    ).toBe("global");
    expect(
      resolveDefaultFilterMode({
        filters: ["workspace"],
        workspaces: true,
        hasVcsRoot: false,
      }),
    ).toBe("global");
  });
});
