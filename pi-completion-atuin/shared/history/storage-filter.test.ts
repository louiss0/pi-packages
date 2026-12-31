/**
 * Ports of the upstream storage-filter contract tests
 * (`vendor/atuin/v18.30.0/crates/atuin-client/src/history.rs` `should_save`
 * cases, `normalize_command_for_storage` cases, and the `store_failed`
 * end-history cases in `atuin/src/command/client/history.rs`), plus the
 * ticket's reporting-safety requirements.
 */
import { describe, expect, it } from "vitest";

import {
  createHistoryEntryFilter,
  type HistoryEntryFilterSettings,
} from "./storage-filter";

const PRIVACY_SETTINGS: HistoryEntryFilterSettings = {
  historyFilter: ["^psql"],
  cwdFilter: ["^/supasecret"],
  secretsFilter: true,
  stripTrailingWhitespace: true,
  storeFailed: true,
};

function makeFilter(overrides: Partial<HistoryEntryFilterSettings> = {}) {
  const result = createHistoryEntryFilter({
    ...PRIVACY_SETTINGS,
    ...overrides,
  });
  if (!result.ok) throw new Error(`filter config rejected: ${result.error}`);
  return result.filter;
}

describe("should_save privacy filters", () => {
  const filter = makeFilter();

  it.each([
    ["echo foo", "/", 0, true, null],
    [" echo bar", "/", 0, false, "leading-space"],
    ["", "/", 0, false, "empty-command"],
    [
      "curl foo.com/bar?key=sk_test_1234567890abcdefghijklmnop",
      "/",
      0,
      false,
      "secret",
    ],
    ["echo ohno", "/supasecret", 0, false, "cwd-filter"],
    ["psql", "/supasecret", 0, false, "history-filter"],
  ])("%j", (command, cwd, exit, store, reason) => {
    const decision = filter.evaluate({ command, cwd, exit });
    expect(decision.store).toBe(store);
    expect(decision.reason).toBe(reason);
  });

  it("honours secrets_filter = false as an explicit opt-out", () => {
    const open = makeFilter({ secretsFilter: false });
    const decision = open.evaluate({
      command: "curl foo.com/bar?key=sk_test_1234567890abcdefghijklmnop",
      cwd: "/",
      exit: 0,
    });
    expect(decision.store).toBe(true);
    expect(decision.reason).toBeNull();
  });

  it("still applies history/cwd filters when secrets_filter is off", () => {
    const open = makeFilter({ secretsFilter: false });
    expect(
      open.evaluate({ command: "psql -c x", cwd: "/", exit: 0 }).reason,
    ).toBe("history-filter");
    expect(
      open.evaluate({ command: "ls", cwd: "/supasecret", exit: 0 }).reason,
    ).toBe("cwd-filter");
  });

  it("drops commands containing a NUL byte", () => {
    const decision = filter.evaluate({
      command: "hello\0world",
      cwd: "/",
      exit: 0,
    });
    expect(decision.store).toBe(false);
    expect(decision.reason).toBe("nul-byte");
  });
});

describe("store_failed", () => {
  it.each([
    [false, 1, false],
    [false, -1, false], // unknown/signal exit sentinel counts as non-zero
    [false, 0, true],
    [true, 1, true],
  ])("storeFailed=%s exit=%s -> store=%s", (storeFailed, exit, store) => {
    const filter = makeFilter({ storeFailed });
    const decision = filter.evaluate({ command: "false", cwd: "/", exit });
    expect(decision.store).toBe(store);
    if (!store) expect(decision.reason).toBe("failed-command");
  });

  it("does not apply the exit check when exit is unknown", () => {
    const filter = makeFilter({ storeFailed: false });
    const decision = filter.evaluate({ command: "false", cwd: "/" });
    expect(decision.store).toBe(true);
  });
});

describe("normalize_command_for_storage", () => {
  it.each([
    ["ls   \t", "ls"],
    ["printf foo\\ ", "printf foo\\ "],
    ["printf foo\\\\ ", "printf foo\\\\"],
  ])("strips by default %j", (input, expected) => {
    const f = makeFilter({ historyFilter: [], cwdFilter: [] });
    expect(f.evaluate({ command: input, cwd: "/", exit: 0 }).command).toBe(
      expected,
    );
  });

  it("keeps trailing whitespace when strip_trailing_whitespace is off", () => {
    const f = makeFilter({
      historyFilter: [],
      cwdFilter: [],
      stripTrailingWhitespace: false,
    });
    expect(f.evaluate({ command: "ls   \t", cwd: "/", exit: 0 }).command).toBe(
      "ls   \t",
    );
  });

  it("returns the normalized command only when storing", () => {
    const filter = makeFilter({ historyFilter: ["^psql"], cwdFilter: [] });
    expect(
      filter.evaluate({ command: "ls  ", cwd: "/", exit: 0 }).command,
    ).toBe("ls");
    expect(
      filter.evaluate({ command: " psql", cwd: "/", exit: 0 }).command,
    ).toBeNull();
  });
});

describe("createHistoryEntryFilter config validation", () => {
  it("rejects an invalid history_filter regex instead of silently ignoring it", () => {
    const result = createHistoryEntryFilter({
      historyFilter: ["("],
      cwdFilter: [],
      secretsFilter: true,
      stripTrailingWhitespace: true,
      storeFailed: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
  });

  it("rejects an invalid cwd_filter regex", () => {
    const result = createHistoryEntryFilter({
      historyFilter: [],
      cwdFilter: ["[unclosed"],
      secretsFilter: true,
      stripTrailingWhitespace: true,
      storeFailed: true,
    });
    expect(result.ok).toBe(false);
  });

  it("accepts empty filter lists", () => {
    const result = createHistoryEntryFilter({
      historyFilter: [],
      cwdFilter: [],
      secretsFilter: true,
      stripTrailingWhitespace: true,
      storeFailed: true,
    });
    expect(result.ok).toBe(true);
  });
});

describe("filter reporting never leaks text", () => {
  const filter = makeFilter();

  const SECRET_COMMAND =
    "curl foo.com/bar?key=sk_test_1234567890abcdefghijklmnop --token hunter2";

  it("drop decisions carry an enum reason and no command text", () => {
    const decision = filter.evaluate({
      command: SECRET_COMMAND,
      cwd: "/supasecret",
      exit: 1,
    });
    expect(decision.store).toBe(false);
    expect(decision.command).toBeNull();
    expect(typeof decision.reason).toBe("string");
    const serialized = JSON.stringify(decision);
    expect(serialized).not.toContain("sk_test_");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("curl");
    expect(serialized).not.toContain("^psql");
    expect(serialized).not.toContain("^/supasecret");
  });

  it("describe() surfaces filter state without pattern text", () => {
    const description = filter.describe();
    expect(description.secretsFilter).toBe("on");
    expect(description.historyFilterCount).toBe(1);
    expect(description.cwdFilterCount).toBe(1);
    const serialized = JSON.stringify(description);
    expect(serialized).not.toContain("psql");
    expect(serialized).not.toContain("supasecret");
  });

  it("describe() surfaces secrets_filter = false", () => {
    const open = makeFilter({ secretsFilter: false });
    expect(open.describe().secretsFilter).toBe("off");
  });
});
