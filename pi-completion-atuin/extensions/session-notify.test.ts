import { describe, expect, it, vi } from "vitest";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { createSessionNotifier } from "./session-notify";

function makeCtx(mode: ExtensionContext["mode"]) {
  return {
    mode,
    ui: { notify: vi.fn() },
  } as unknown as Pick<ExtensionContext, "mode" | "ui">;
}

describe("createSessionNotifier", () => {
  it("uses ui.notify in tui mode and never touches stderr", () => {
    const ctx = makeCtx("tui");
    const stderr: string[] = [];
    const notify = createSessionNotifier(ctx, {
      writeStderr: (message) => stderr.push(message),
    });
    notify("heads up", "warning");
    expect(ctx.ui.notify).toHaveBeenCalledWith("heads up", "warning");
    expect(stderr).toHaveLength(0);
  });

  it.each(["rpc", "json", "print"] as const)(
    "writes to stderr instead of ui.notify in %s mode",
    (mode) => {
      const ctx = makeCtx(mode);
      const stderr: string[] = [];
      const notify = createSessionNotifier(ctx, {
        writeStderr: (message) => stderr.push(message),
      });
      notify("rec warn", "warning");
      notify("rec info", "info");
      // stdout is the machine-readable stream in every headless mode —
      // ui.notify must not be called (no-op or protocol frames).
      expect(ctx.ui.notify).not.toHaveBeenCalled();
      expect(stderr).toEqual(["warning: rec warn", "rec info"]);
    },
  );

  it("defaults the headless sink to console.error (stderr)", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const ctx = makeCtx("print");
      createSessionNotifier(ctx)("default sink", "error");
      expect(spy).toHaveBeenCalledWith("error: default sink");
      expect(ctx.ui.notify).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
