import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { RecorderNotifyLevel } from "../shared/history/recorder";

/** Warning sink shared by the recorder and agent-recorder `notify` deps. */
export type SessionNotify = (
  message: string,
  level: RecorderNotifyLevel,
) => void;

export interface SessionNotifierOptions {
  /**
   * stderr sink for headless modes; defaults to `console.error`. Stderr —
   * never stdout — matching Pi's own diagnostics convention in the
   * non-interactive modes.
   */
  writeStderr?: (message: string) => void;
}

/**
 * Route a session warning somewhere safe for the current run mode:
 *
 * - `tui`: `ctx.ui.notify`, the interactive notification surface.
 * - `rpc`/`json`/`print`: headless. `ctx.ui.notify` is either a no-op
 *   (print/json) or emits `extension_ui_request` frames onto the stdout
 *   protocol stream (rpc) — and print/json stdout is the machine-readable
 *   event stream — so warnings go to stderr instead. Messages are already
 *   secret-safe: enum drop reasons and redacted error details only, never
 *   command text or matched secret patterns.
 */
export function createSessionNotifier(
  ctx: Pick<ExtensionContext, "mode" | "ui">,
  options: SessionNotifierOptions = {},
): SessionNotify {
  const writeStderr =
    options.writeStderr ??
    ((message: string) => {
      console.error(message);
    });
  return (message, level) => {
    if (ctx.mode === "tui") {
      ctx.ui.notify(message, level);
      return;
    }
    writeStderr(level === "info" ? message : `${level}: ${message}`);
  };
}
