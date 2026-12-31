import { describe, expect, it } from "vitest";

import {
  type CompletionQueryInput,
  resolveCompletionHost,
  resolveCompletionQuery,
  resolveCompletionSession,
} from "./query";
import type { AtuinSearchInspection } from "../state/types";

const DEFAULT_SEARCH: AtuinSearchInspection = {
  filters: [
    "global",
    "host",
    "session",
    "session-preload",
    "workspace",
    "directory",
  ],
  workspaces: true,
  recencyScoreMultiplier: 1,
  frequencyScoreMultiplier: 1,
  frecencyScoreMultiplier: 1,
};

function queryInput(
  overrides: Partial<CompletionQueryInput> = {},
): CompletionQueryInput {
  return {
    env: {},
    cwd: "/work/project",
    hostname: "testhost",
    vcsRoot: undefined,
    search: DEFAULT_SEARCH,
    ...overrides,
  };
}

describe("resolveCompletionSession", () => {
  it("inherits ATUIN_SESSION verbatim when set", () => {
    expect(resolveCompletionSession({ ATUIN_SESSION: " inherited-id " })).toBe(
      " inherited-id ",
    );
  });

  it("generates a fresh id when ATUIN_SESSION is unset or empty", () => {
    const generated = () => "generated-id";
    expect(resolveCompletionSession({}, generated)).toBe("generated-id");
    expect(resolveCompletionSession({ ATUIN_SESSION: "" }, generated)).toBe(
      "generated-id",
    );
  });
});

describe("resolveCompletionHost", () => {
  it("prefers ATUIN_HOST_NAME over the OS hostname", () => {
    expect(
      resolveCompletionHost({ ATUIN_HOST_NAME: "envhost" }, "oshost"),
    ).toBe("envhost");
  });

  it("falls back to the OS hostname, then unknown-host", () => {
    expect(resolveCompletionHost({}, "oshost")).toBe("oshost");
    expect(resolveCompletionHost({}, undefined)).toBe("unknown-host");
    expect(resolveCompletionHost({ ATUIN_HOST_NAME: "" }, undefined)).toBe(
      "unknown-host",
    );
  });
});

describe("resolveCompletionQuery", () => {
  it("assembles the static query context once", () => {
    const resolution = resolveCompletionQuery(
      queryInput({
        env: { ATUIN_SESSION: "sess-1", ATUIN_HOST_NAME: "envhost" },
        cwd: "/work/project",
        hostname: "oshost",
        vcsRoot: "/work",
        generateSessionId: () => "unused",
      }),
    );
    expect(resolution.context).toEqual({
      session: "sess-1",
      cwd: "/work/project",
      host: "envhost",
      vcsRoot: "/work",
    });
    expect(resolution.modes).toEqual(["global"]);
    expect(resolution.frecencyMultipliers).toEqual({
      recency: 1,
      frequency: 1,
      frecency: 1,
    });
    expect(resolution.ignoredFilterModes).toEqual([]);
  });

  it("omits vcsRoot from the context when no VCS root was found", () => {
    const resolution = resolveCompletionQuery(queryInput());
    expect(resolution.context.vcsRoot).toBeUndefined();
    expect("vcsRoot" in resolution.context).toBe(false);
  });

  it("resolves filter_mode when it is a member of search.filters", () => {
    const resolution = resolveCompletionQuery(
      queryInput({
        vcsRoot: "/work",
        search: {
          ...DEFAULT_SEARCH,
          filterMode: "directory",
          filters: ["workspace", "directory"],
        },
      }),
    );
    expect(resolution.modes).toEqual(["directory"]);
  });

  it("falls back to the first eligible filter and skips ineligible workspace", () => {
    const resolution = resolveCompletionQuery(
      queryInput({
        // No vcsRoot → workspace is ineligible even though listed first.
        search: {
          ...DEFAULT_SEARCH,
          filters: ["workspace", "directory"],
        },
      }),
    );
    expect(resolution.modes).toEqual(["directory"]);
  });

  it("collects unrecognized raw filter values instead of failing", () => {
    const resolution = resolveCompletionQuery(
      queryInput({
        search: {
          ...DEFAULT_SEARCH,
          filterMode: "bogus-mode",
          filters: ["global", "not-a-mode", "session"],
        },
      }),
    );
    expect(resolution.ignoredFilterModes).toEqual(["bogus-mode", "not-a-mode"]);
    // "global" is first eligible → effective mode.
    expect(resolution.modes).toEqual(["global"]);
  });

  it("maps upstream score multipliers into frecency inputs", () => {
    const resolution = resolveCompletionQuery(
      queryInput({
        search: {
          ...DEFAULT_SEARCH,
          recencyScoreMultiplier: 0.5,
          frequencyScoreMultiplier: 2,
          frecencyScoreMultiplier: 1.5,
        },
      }),
    );
    expect(resolution.frecencyMultipliers).toEqual({
      recency: 0.5,
      frequency: 2,
      frecency: 1.5,
    });
  });
});
