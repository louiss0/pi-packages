import { describe, expect, it } from "vitest";

import { planPickerInsertion } from "./insertion";

describe("planPickerInsertion", () => {
  it("inserts `!command` into an empty editor", () => {
    expect(planPickerInsertion("", "git status")).toEqual({
      text: "!git status",
      notice: null,
    });
  });

  it("treats whitespace-only editors as empty", () => {
    expect(planPickerInsertion("   \n  ", "ls -la")).toEqual({
      text: "!ls -la",
      notice: null,
    });
  });

  it("replaces the command of a `!` shell draft, preserving the prefix", () => {
    expect(planPickerInsertion("!git sta", "git status")).toEqual({
      text: "!git status",
      notice: null,
    });
  });

  it("preserves a `!!` prefix", () => {
    expect(planPickerInsertion("!!git sta", "git status")).toEqual({
      text: "!!git status",
      notice: null,
    });
  });

  it("replaces a bare `!`/`!!` marker with the picked command", () => {
    expect(planPickerInsertion("!", "git status")).toEqual({
      text: "!git status",
      notice: null,
    });
    expect(planPickerInsertion("!!  ", "npm test")).toEqual({
      text: "!!npm test",
      notice: null,
    });
  });

  it("tolerates whitespace before the `!` marker", () => {
    expect(planPickerInsertion("  !git sta", "git status")).toEqual({
      text: "!git status",
      notice: null,
    });
  });

  it("never overwrites a non-shell draft — warns instead", () => {
    const plan = planPickerInsertion("please review this diff", "git status");
    expect(plan.text).toBeNull();
    expect(plan.notice).not.toBeNull();
  });

  it("warns for shell-looking text without the `!` marker", () => {
    const plan = planPickerInsertion("git sta", "git status");
    expect(plan.text).toBeNull();
    expect(plan.notice).not.toBeNull();
  });
});
