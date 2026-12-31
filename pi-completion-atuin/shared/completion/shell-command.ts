/**
 * Pi-free parsing of the Pi editor text into a "shell command" completion
 * context.
 *
 * Pi executes editor text starting with `!` (or `!!` to skip confirm) as a
 * bash command (`editor.js` `submit` → `text.trim()` → `startsWith("!")` →
 * `bash` tool). Inline Atuin completion applies only while the cursor sits
 * at the very end of such a command, after at least `triggerAfterChars`
 * typed command characters. The whole typed command is replaced on accept —
 * never `prefix + selected`, which would concatenate garbage.
 */

/** Where the preserved prefix ends and the typed command begins. */
export interface ShellCommandEdit {
  /**
   * Offset in the joined editor text where the typed command starts: after
   * leading whitespace, the `!`/`!!` marker, and any whitespace following it.
   * Everything before this offset (`  !! ` etc.) is preserved verbatim.
   */
  commandStart: number;
  /**
   * The typed command with surrounding whitespace removed — the
   * case-sensitive match prefix. Interior whitespace is preserved verbatim.
   */
  typedCommand: string;
}

/**
 * Flatten editor lines into the joined text offset of the cursor, or
 * `undefined` when the cursor position is not representable.
 */
export function editorTextOffset(
  lines: readonly string[],
  cursorLine: number,
  cursorCol: number,
): number | undefined {
  if (
    !Number.isInteger(cursorLine) ||
    !Number.isInteger(cursorCol) ||
    cursorLine < 0 ||
    cursorCol < 0 ||
    cursorLine >= lines.length
  ) {
    return undefined;
  }
  const line = lines[cursorLine];
  if (line === undefined || cursorCol > line.length) {
    return undefined;
  }
  let offset = cursorCol;
  for (let i = 0; i < cursorLine; i += 1) {
    offset += (lines[i]?.length ?? 0) + 1; // +1 for the "\n" join
  }
  return offset;
}

/**
 * Return the shell-command edit context when `text` up to `cursorOffset`
 * is a Pi `!`/`!!` shell command and the cursor is at the very end of the
 * text (the "end of shell command" rule — completion never fires mid-line).
 * Returns `undefined` for ordinary prompts, mid-line cursors, and text
 * whose first non-whitespace character is not `!`.
 */
export function shellCommandEditAtEnd(
  lines: readonly string[],
  cursorLine: number,
  cursorCol: number,
): ShellCommandEdit | undefined {
  const offset = editorTextOffset(lines, cursorLine, cursorCol);
  if (offset === undefined) {
    return undefined;
  }
  const text = lines.join("\n");
  if (offset !== text.length) {
    return undefined;
  }
  return parseShellCommandText(text);
}

/**
 * Parse `text` (cursor already known to be at its end) into a
 * {@link ShellCommandEdit}, or `undefined` when it is not a leading-`!`
 * shell command. `!!!cmd` keeps the upstream `!!` prefix and treats the
 * third `!` as part of the command, matching `text.slice(2)` semantics.
 */
export function parseShellCommandText(
  text: string,
): ShellCommandEdit | undefined {
  const match = /^\s*!(?:!)?\s*/.exec(text);
  if (match === null) {
    return undefined;
  }
  const commandStart = match[0].length;
  return {
    commandStart,
    typedCommand: text.slice(commandStart).trim(),
  };
}

/**
 * Build the replacement text for accepting `newCommand`: everything before
 * `commandStart` (leading whitespace, `!`/`!!`, separating whitespace) is
 * preserved; the typed command is replaced wholesale.
 */
export function replaceShellCommand(
  text: string,
  edit: ShellCommandEdit,
  newCommand: string,
): string {
  return text.slice(0, edit.commandStart) + newCommand;
}
