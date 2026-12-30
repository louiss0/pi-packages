import { describe, expect, it } from "vitest";

import {
  cmdOriginParts,
  decodeHistoryRow,
  flattenCommandText,
  isAgentAuthored,
  KNOWN_AGENTS,
} from "./entries";
import type { HistoryEntry } from "./types";

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "abc123",
    timestamp: 1_700_000_000_000_000_000n,
    duration: 5_000_000n,
    exit: 0,
    command: "git status",
    cwd: "/work/repo",
    session: "sess",
    hostname: "mymachine:ellie",
    deleted_at: null,
    author: null,
    intent: null,
    shell: null,
    author_kind: null,
    ...overrides,
  };
}

describe("decodeHistoryRow", () => {
  it("decodes the pinned column set", () => {
    const entry = decodeHistoryRow(row());
    expect(entry).toMatchObject({
      id: "abc123",
      timestampNs: 1_700_000_000_000_000_000n,
      durationNs: 5_000_000n,
      exit: 0,
      command: "git status",
      cwd: "/work/repo",
      session: "sess",
      hostname: "mymachine:ellie",
      author: "ellie",
    });
    expect(entry.intent).toBeUndefined();
    expect(entry.shell).toBeUndefined();
    expect(entry.authorKind).toBeUndefined();
    expect(entry.deletedAtNs).toBeUndefined();
  });

  it("defaults a blank author to the hostname's user half", () => {
    expect(decodeHistoryRow(row({ author: "   " })).author).toBe("ellie");
    expect(decodeHistoryRow(row({ author: "  pi  " })).author).toBe("  pi  ");
  });

  it("defaults author to the whole hostname when colonless", () => {
    // Upstream CmdOrigin::try_from fails without ':' → err.0 = hostname.
    expect(decodeHistoryRow(row({ hostname: "barehost" })).author).toBe(
      "barehost",
    );
  });

  it("uses the user half after the FIRST colon only", () => {
    const entry = decodeHistoryRow(row({ hostname: "host:us:er" }));
    expect(entry.author).toBe("us:er");
  });

  it("keeps intent/shell only when present and maps author_kind", () => {
    const entry = decodeHistoryRow(
      row({ intent: "why", shell: "bash", author_kind: 2 }),
    );
    expect(entry.intent).toBe("why");
    expect(entry.shell).toBe("bash");
    expect(entry.authorKind).toBe("agent");
    expect(decodeHistoryRow(row({ author_kind: 1 })).authorKind).toBe("user");
    // Unknown kinds (written by a newer Atuin) decode as unstated.
    expect(
      decodeHistoryRow(row({ author_kind: 7 })).authorKind,
    ).toBeUndefined();
    expect(
      decodeHistoryRow(row({ author_kind: -1 })).authorKind,
    ).toBeUndefined();
  });

  it("surfaces deleted_at only when set", () => {
    const entry = decodeHistoryRow(row({ deleted_at: 42n }));
    expect(entry.deletedAtNs).toBe(42n);
  });

  it("accepts number-typed integers from non-bigint seams", () => {
    const entry = decodeHistoryRow(
      row({ timestamp: 1_700_000_000, duration: 5, exit: 1 }),
    );
    expect(entry.timestampNs).toBe(1_700_000_000n);
    expect(entry.durationNs).toBe(5n);
    expect(entry.exit).toBe(1);
  });
});

describe("isAgentAuthored", () => {
  const entry = (overrides: Partial<HistoryEntry>): HistoryEntry => ({
    id: "x",
    timestampNs: 0n,
    durationNs: 0n,
    exit: 0,
    command: "c",
    cwd: "/w",
    session: "s",
    hostname: "host:user",
    author: "user",
    ...overrides,
  });

  it("author_kind is authoritative over the name heuristic", () => {
    expect(
      isAgentAuthored(entry({ authorKind: "agent", author: "user" })),
    ).toBe(true);
    expect(isAgentAuthored(entry({ authorKind: "user", author: "pi" }))).toBe(
      false,
    );
  });

  it("flags known agent names when the author is not the defaulted user", () => {
    expect(
      isAgentAuthored(entry({ author: "pi", hostname: "host:ellie" })),
    ).toBe(true);
    expect(KNOWN_AGENTS).toContain("pi");
  });

  it("does not flag an author that is only the origin's default user", () => {
    // A human whose username is "pi": author defaulted to the same value.
    expect(isAgentAuthored(entry({ author: "pi", hostname: "host:pi" }))).toBe(
      false,
    );
    // Colonless legacy origin: the default is the whole hostname.
    expect(isAgentAuthored(entry({ author: "pi", hostname: "pi" }))).toBe(
      false,
    );
    // `host:unknown-user` origins default the author to the host upstream.
    expect(
      isAgentAuthored(entry({ author: "pi", hostname: "pi:unknown-user" })),
    ).toBe(false);
    // `host:` has an empty user — "pi" is not the defaulted name, so the
    // known-agent name wins (upstream `is_agent` semantics).
    expect(isAgentAuthored(entry({ author: "pi", hostname: "pi:" }))).toBe(
      true,
    );
  });
});

describe("cmdOriginParts / flattenCommandText", () => {
  it("splits host:user leniently", () => {
    expect(cmdOriginParts("h:u")).toEqual({ host: "h", user: "u" });
    expect(cmdOriginParts("bare")).toEqual({
      host: "bare",
      user: "unknown-user",
    });
    expect(cmdOriginParts("h:")).toEqual({ host: "h", user: "" });
  });

  it("flattens multi-line commands for display", () => {
    expect(flattenCommandText("echo one\necho two")).toBe(
      "echo one ⏎ echo two",
    );
    expect(flattenCommandText("  git status  ")).toBe("git status");
  });
});
