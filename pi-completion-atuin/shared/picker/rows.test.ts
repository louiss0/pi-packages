import { describe, expect, it } from "vitest";

import type { HistoryEntry } from "../history/types";
import {
  buildPickerRow,
  formatPickerCwd,
  formatPickerRowDescription,
  type PickerRow,
} from "./rows";

const NOW_NS = 1_700_000_000_000_000_000n;

function entry(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id: "row-1",
    timestampNs: NOW_NS - 3_600_000_000_000n, // 1h ago
    durationNs: 1_000_000n,
    exit: 0,
    command: "git status",
    cwd: "/work/project",
    session: "sess",
    hostname: "myhost:me",
    author: "me",
    ...overrides,
  };
}

function row(overrides: Partial<PickerRow> = {}): PickerRow {
  return {
    ...buildPickerRow(entry(), { host: "myhost", score: 10 }),
    ...overrides,
  };
}

describe("buildPickerRow", () => {
  it("keeps the raw command and flattened display text", () => {
    const built = buildPickerRow(
      entry({ command: "echo one\necho two", id: "r1" }),
      { host: "myhost", score: 42 },
    );
    expect(built.id).toBe("r1");
    expect(built.command).toBe("echo one\necho two");
    expect(built.flattened).toBe("echo one ⏎ echo two");
    expect(built.score).toBe(42);
    expect(built.entry.command).toBe("echo one\necho two");
  });

  it("marks agent-authored rows via the upstream heuristic", () => {
    const agent = buildPickerRow(
      entry({ author: "pi", hostname: "myhost:me" }),
      { host: "myhost" },
    );
    // author "pi" is a KNOWN_AGENT and differs from the defaulted author
    // ("me") → agent-authored.
    expect(agent.agentAuthored).toBe(true);

    const user = buildPickerRow(entry(), { host: "myhost" });
    expect(user.agentAuthored).toBe(false);
  });

  it("sets foreignHost only when the origin host differs from current", () => {
    const foreign = buildPickerRow(entry({ hostname: "build-box:ci" }), {
      host: "myhost",
    });
    expect(foreign.foreignHost).toBe("build-box");

    const local = buildPickerRow(entry({ hostname: "MYHOST:me" }), {
      host: "myhost",
    });
    expect(local.foreignHost).toBeUndefined();
  });

  it("treats a colonless hostname as a bare host", () => {
    const built = buildPickerRow(entry({ hostname: "otherhost" }), {
      host: "myhost",
    });
    expect(built.foreignHost).toBe("otherhost");
  });
});

describe("formatPickerCwd", () => {
  it("returns the cwd unchanged without a home dir", () => {
    expect(formatPickerCwd("/work/project", undefined)).toBe("/work/project");
    expect(formatPickerCwd("/work/project", "")).toBe("/work/project");
  });

  it("shortens the home directory to ~", () => {
    expect(formatPickerCwd("/home/u", "/home/u")).toBe("~");
    expect(formatPickerCwd("/home/u/projects/pi", "/home/u")).toBe(
      "~/projects/pi",
    );
  });

  it("does not shorten sibling prefixes or unrelated paths", () => {
    expect(formatPickerCwd("/home/u2/x", "/home/u")).toBe("/home/u2/x");
    expect(formatPickerCwd("/etc", "/home/u")).toBe("/etc");
  });

  it("honours case-insensitive matching on Windows-style paths", () => {
    expect(
      formatPickerCwd("C:\\Users\\u\\proj", "c:\\users\\u", {
        caseInsensitive: true,
      }),
    ).toBe("~\\proj");
    // Case-sensitive mode keeps them distinct.
    expect(
      formatPickerCwd("C:\\Users\\u\\proj", "c:\\users\\u", {
        caseInsensitive: false,
      }),
    ).toBe("C:\\Users\\u\\proj");
  });
});

describe("formatPickerRowDescription", () => {
  it("renders time and cwd for a plain successful row", () => {
    const text = formatPickerRowDescription(
      row({ cwd: "/work/project" }),
      NOW_NS,
      "/home/u",
    );
    expect(text).toBe("1h ago · /work/project");
  });

  it("marks non-zero exits but not the unknown sentinel", () => {
    expect(formatPickerRowDescription(row({ exit: 1 }), NOW_NS)).toContain(
      "✗ exit 1",
    );
    expect(formatPickerRowDescription(row({ exit: -1 }), NOW_NS)).not.toContain(
      "✗",
    );
    expect(formatPickerRowDescription(row({ exit: 0 }), NOW_NS)).not.toContain(
      "✗",
    );
  });

  it("marks agent-authored and foreign-host rows", () => {
    const text = formatPickerRowDescription(
      row({ agentAuthored: true, foreignHost: "build-box" }),
      NOW_NS,
    );
    expect(text).toContain("agent");
    expect(text).toContain("build-box");
  });

  it("shortens cwd under the provided home dir", () => {
    const text = formatPickerRowDescription(
      row({ cwd: "/home/u/work" }),
      NOW_NS,
      "/home/u",
    );
    expect(text).toContain("~/work");
    expect(text).not.toContain("/home/u/work");
  });
});
