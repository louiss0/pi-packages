import { describe, expect, it } from "vitest";

import {
  editorTextOffset,
  parseShellCommandText,
  replaceShellCommand,
  shellCommandEditAtEnd,
} from "./shell-command";

describe("editorTextOffset", () => {
  it("computes the joined-text offset of the cursor", () => {
    expect(editorTextOffset(["abc", "de"], 0, 2)).toBe(2);
    expect(editorTextOffset(["abc", "de"], 1, 1)).toBe(5);
  });

  it("rejects out-of-range positions", () => {
    expect(editorTextOffset([], 0, 0)).toBeUndefined();
    expect(editorTextOffset(["ab"], 1, 0)).toBeUndefined();
    expect(editorTextOffset(["ab"], 0, 3)).toBeUndefined();
    expect(editorTextOffset(["ab"], -1, 0)).toBeUndefined();
  });
});

describe("parseShellCommandText", () => {
  it("parses a simple ! command", () => {
    expect(parseShellCommandText("!git ch")).toEqual({
      commandStart: 1,
      typedCommand: "git ch",
    });
  });

  it("preserves !! and extra whitespace before the command", () => {
    expect(parseShellCommandText("!!git ch")).toEqual({
      commandStart: 2,
      typedCommand: "git ch",
    });
    expect(parseShellCommandText("  ! git ch")).toEqual({
      commandStart: 4,
      typedCommand: "git ch",
    });
    expect(parseShellCommandText("\t!!\tgit ch")).toEqual({
      commandStart: 4,
      typedCommand: "git ch",
    });
  });

  it("treats a third bang as part of the command (upstream slice(2))", () => {
    expect(parseShellCommandText("!!!git ch")).toEqual({
      commandStart: 2,
      typedCommand: "!git ch",
    });
  });

  it("trims surrounding whitespace but keeps interior whitespace", () => {
    expect(parseShellCommandText("!git  ch  ")).toEqual({
      commandStart: 1,
      typedCommand: "git  ch",
    });
    expect(parseShellCommandText("!   ")).toEqual({
      commandStart: 4,
      typedCommand: "",
    });
    expect(parseShellCommandText("!")).toEqual({
      commandStart: 1,
      typedCommand: "",
    });
  });

  it("rejects non-bang text and mid-text bangs", () => {
    expect(parseShellCommandText("git ch")).toBeUndefined();
    expect(parseShellCommandText("echo !git ch")).toBeUndefined();
    expect(parseShellCommandText("/command arg")).toBeUndefined();
    expect(parseShellCommandText("")).toBeUndefined();
  });
});

describe("shellCommandEditAtEnd", () => {
  it("returns the edit only when the cursor is at the end of the text", () => {
    expect(shellCommandEditAtEnd(["!git ch"], 0, 7)).toEqual({
      commandStart: 1,
      typedCommand: "git ch",
    });
    // Mid-line cursor: not the end of the command.
    expect(shellCommandEditAtEnd(["!git ch"], 0, 4)).toBeUndefined();
    // Cursor on an earlier line of a multiline buffer.
    expect(shellCommandEditAtEnd(["!git", "ch"], 0, 4)).toBeUndefined();
    // Cursor at end of a multiline buffer: the newline is interior.
    expect(shellCommandEditAtEnd(["!git", "ch"], 1, 2)).toEqual({
      commandStart: 1,
      typedCommand: "git\nch",
    });
  });

  it("rejects ordinary prompts", () => {
    expect(shellCommandEditAtEnd(["hello"], 0, 5)).toBeUndefined();
    expect(shellCommandEditAtEnd(["  git status"], 0, 13)).toBeUndefined();
  });
});

describe("replaceShellCommand", () => {
  it("replaces the whole typed command, preserving the bang prefix", () => {
    const text = "!!git ch";
    const edit = parseShellCommandText(text);
    expect(edit).toBeDefined();
    expect(replaceShellCommand(text, edit!, "git checkout main")).toBe(
      "!!git checkout main",
    );
  });

  it("preserves leading whitespace and the space after the bang", () => {
    const text = "  ! git ch";
    const edit = parseShellCommandText(text);
    expect(replaceShellCommand(text, edit!, "git checkout main")).toBe(
      "  ! git checkout main",
    );
  });
});
