/**
 * Pi-free smart insertion planning for the history picker (issue #63).
 *
 * The spec's non-destructive rule:
 * - an empty editor receives `!command` (Atuin shell-execution prefix);
 * - an editor holding only a `!`/`!!` shell draft has its command replaced
 *   while the bang prefix is preserved;
 * - any other non-empty draft (prose, a partial prompt) is left untouched
 *   and the caller warns instead of overwriting.
 */

/** What the host should do with a picked command. */
export interface PickerInsertionPlan {
  /**
   * Full replacement text for the editor, or `null` when the existing draft
   * must be preserved (the `notice` is then shown to the user).
   */
  readonly text: string | null;
  /** User-facing warning when `text` is `null`; otherwise `null`. */
  readonly notice: string | null;
}

const NOT_INSERTED_NOTICE =
  "History pick not inserted — the editor already contains a draft.";

/**
 * Plan how a picked history command lands in the editor. `command` is the
 * raw executable command (never the flattened display text).
 */
export function planPickerInsertion(
  editorText: string,
  command: string,
): PickerInsertionPlan {
  const trimmed = editorText.trim();
  if (trimmed === "") {
    return { text: `!${command}`, notice: null };
  }

  // Shell draft: a leading run of `!` (the Atuin execution markers `!` and
  // `!!`). Everything after the bang run is the command being replaced.
  const bangMatch = /^!+/.exec(trimmed);
  if (bangMatch !== null) {
    const prefix = bangMatch[0];
    return { text: `${prefix}${command}`, notice: null };
  }

  return { text: null, notice: NOT_INSERTED_NOTICE };
}
