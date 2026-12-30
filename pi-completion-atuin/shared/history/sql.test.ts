import { describe, expect, it } from "vitest";

import {
  compileHistoryQuery,
  originSqlFilter,
  prefixSuccessor,
  workspaceSqlFilter,
} from "./sql";
import type { HistoryQueryContext } from "./types";

const ctx = (
  overrides: Partial<HistoryQueryContext> = {},
): HistoryQueryContext => ({
  session: "sess-1",
  cwd: "/work/repo",
  host: "MyHost",
  ...overrides,
});

describe("originSqlFilter", () => {
  it("matches the host exactly or as a host: prefix range, lowercased", () => {
    const { sql, params } = originSqlFilter("MyHost");
    expect(sql).toBe(
      "(lower(hostname) = ? OR (lower(hostname) >= ? AND lower(hostname) < ?))",
    );
    expect(params).toEqual(["myhost", "myhost:", "myhost;"]);
  });
});

describe("workspaceSqlFilter", () => {
  it("matches the root exactly and everything below it", () => {
    const { sql, params } = workspaceSqlFilter("/work/repo", "/");
    expect(sql).toBe("(cwd = ? OR cwd LIKE ? ESCAPE '\\')");
    expect(params).toEqual(["/work/repo", "/work/repo/%"]);
  });

  it("excludes sibling directories sharing a name prefix", () => {
    const { params } = workspaceSqlFilter("/work/repo", "/");
    const like = String(params[1]);
    // "/work/repo-server/x" must not match: the prefix ends with a separator.
    expect(like.startsWith("/work/repo/")).toBe(true);
  });

  it("escapes LIKE wildcards in the root", () => {
    const { params } = workspaceSqlFilter("/work/100%_dir", "/");
    expect(params[1]).toBe("/work/100\\%\\_dir/%");
  });

  it("escapes backslashes before other wildcards", () => {
    const { params } = workspaceSqlFilter("C:\\work\\repo", "\\");
    expect(params).toEqual(["C:\\work\\repo", "C:\\\\work\\\\repo\\\\%"]);
  });

  it("keeps the separator on filesystem roots", () => {
    const posix = workspaceSqlFilter("/", "/");
    expect(posix.params[0]).toBe("/");
    const win = workspaceSqlFilter("C:\\", "\\");
    expect(win.params[0]).toBe("C:\\");
  });
});

describe("prefixSuccessor", () => {
  it("increments the last code point", () => {
    expect(prefixSuccessor("git")).toBe("giu");
    expect(prefixSuccessor("a")).toBe("b");
  });

  it("handles non-ASCII and max-code-point edges", () => {
    expect(prefixSuccessor("café")).toBe("cafê");
    expect(prefixSuccessor("a\u{10ffff}")).toBe("b");
    expect(prefixSuccessor("\u{10ffff}\u{10ffff}")).toBeUndefined();
  });
});

describe("compileHistoryQuery", () => {
  it("global mode contributes no predicate beyond liveness", () => {
    const { whereSql, params } = compileHistoryQuery({
      context: ctx(),
      modes: ["global"],
    });
    expect(whereSql).toBe("WHERE (deleted_at IS NULL)");
    expect(params).toEqual([]);
  });

  it("ANDs multiple modes in order", () => {
    const { whereSql, params } = compileHistoryQuery({
      context: ctx(),
      modes: ["directory", "session"],
    });
    expect(whereSql).toBe(
      "WHERE (cwd = ?) AND (session = ?) AND (deleted_at IS NULL)",
    );
    expect(params).toEqual(["/work/repo", "sess-1"]);
  });

  it("session-preload ORs the session with the pre-start cutoff", () => {
    // UUIDv7 with ms = 1_700_000_000_000 → start ns = ms * 1e6.
    const ms = 1_700_000_000_000n;
    const hex = ms.toString(16).padStart(12, "0");
    const session = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${"0".repeat(3)}-8000-000000000000`;
    const { whereSql, params } = compileHistoryQuery({
      context: ctx({ session }),
      modes: ["session-preload"],
    });
    expect(whereSql).toBe(
      "WHERE (session = ? OR timestamp < ?) AND (deleted_at IS NULL)",
    );
    expect(params).toEqual([session, ms * 1_000_000n]);
  });

  it("session-preload degrades to a plain session match for bad ids", () => {
    const { whereSql, params } = compileHistoryQuery({
      context: ctx({ session: "ATUIN_SESSION-not-uuid" }),
      modes: ["session-preload"],
    });
    expect(whereSql).toBe("WHERE (session = ?) AND (deleted_at IS NULL)");
    expect(params).toEqual(["ATUIN_SESSION-not-uuid"]);
  });

  it("workspace scopes to the VCS root, not the cwd", () => {
    const { whereSql, params } = compileHistoryQuery(
      {
        context: ctx({ cwd: "/work/repo/sub/dir", vcsRoot: "/work/repo" }),
        modes: ["workspace"],
      },
      { separator: "/" },
    );
    expect(whereSql).toBe(
      "WHERE (cwd = ? OR cwd LIKE ? ESCAPE '\\') AND (deleted_at IS NULL)",
    );
    expect(params).toEqual(["/work/repo", "/work/repo/%"]);
  });

  it("workspace falls back to cwd without a VCS root", () => {
    const { params } = compileHistoryQuery(
      { context: ctx(), modes: ["workspace"] },
      { separator: "/" },
    );
    expect(params).toEqual(["/work/repo", "/work/repo/%"]);
  });

  it("prefix compiles to a case-sensitive range", () => {
    const { whereSql, params } = compileHistoryQuery({
      context: ctx(),
      modes: ["global"],
      prefix: "git",
    });
    expect(whereSql).toBe(
      "WHERE (command >= ? AND command < ?) AND (deleted_at IS NULL)",
    );
    expect(params).toEqual(["git", "giu"]);
  });

  it("empty prefix adds no predicate", () => {
    const { whereSql } = compileHistoryQuery({
      context: ctx(),
      modes: ["global"],
      prefix: "",
    });
    expect(whereSql).toBe("WHERE (deleted_at IS NULL)");
  });

  it("exit filters mirror OptFilters", () => {
    const { whereSql, params } = compileHistoryQuery({
      context: ctx(),
      modes: ["global"],
      exit: [0, 1],
      excludeExit: [130],
      onlyFailed: true,
      includeDeleted: true,
    });
    expect(whereSql).toBe(
      "WHERE (exit IN (?, ?)) AND (exit NOT IN (?)) AND (exit != 0 AND exit != -1)",
    );
    expect(params).toEqual([0, 1, 130]);
  });
});
