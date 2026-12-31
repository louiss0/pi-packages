import { describe, expect, it, vi } from "vitest";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { makeExtensionApi } from "../test/pi-mock";
import type {
  HistoryRecorder,
  HistoryRecorderDeps,
  ShellExecOperations,
} from "../shared/history/recorder";
import piAtuinHistory from "./atuin-history";

type Handler = (event: unknown, ctx: unknown) => unknown;

function handlers(pi: ExtensionAPI): Map<string, Handler> {
  const map = new Map<string, Handler>();
  for (const call of (pi.on as ReturnType<typeof vi.fn>).mock.calls) {
    map.set(call[0] as string, call[1] as Handler);
  }
  return map;
}

const CTX = {
  cwd: "/work/project",
  ui: { notify: vi.fn() },
};

const BASH_EVENT = {
  type: "user_bash",
  command: "git status",
  excludeFromContext: false,
  cwd: "/work/project",
};

function makeRecorder(status: "ready" | "disabled"): {
  recorder: HistoryRecorder;
  wrapExec: ReturnType<typeof vi.fn>;
} {
  const wrapExec = vi.fn((ops: ShellExecOperations) => ops);
  return {
    recorder: {
      status,
      detail: status === "disabled" ? "not logged in" : undefined,
      wrapExec,
      close: vi.fn(),
    } as unknown as HistoryRecorder,
    wrapExec,
  };
}

function setup(status: "ready" | "disabled") {
  const pi = makeExtensionApi();
  const { recorder, wrapExec } = makeRecorder(status);
  const operations = { exec: vi.fn() };
  const createDeps = vi.fn(
    (_overrides?: Partial<HistoryRecorderDeps>) => ({}) as HistoryRecorderDeps,
  );
  const createRecorder = vi.fn(() => recorder);
  const createOperations = vi.fn(() => operations as never);

  piAtuinHistory(pi, { createDeps, createRecorder, createOperations });
  const h = handlers(pi);

  // Simulate a session start.
  h.get("session_start")!({ type: "session_start" }, CTX);
  return {
    pi,
    h,
    recorder,
    wrapExec,
    operations,
    createDeps,
    createRecorder,
    createOperations,
  };
}

describe("piAtuinHistory", () => {
  it("emits the shared settings registry on load", () => {
    const pi = makeExtensionApi();
    piAtuinHistory(pi);
    const emit = pi.events.emit as ReturnType<typeof vi.fn>;
    expect(emit).toHaveBeenCalledWith(
      "pi-extension-settings:register",
      expect.objectContaining({ name: "pi-completion-atuin" }),
    );
  });

  it("returns wrapped local operations for user_bash when ready", () => {
    const { h, wrapExec, operations } = setup("ready");
    const result = h.get("user_bash")!(BASH_EVENT, CTX) as {
      operations: ShellExecOperations;
    };
    expect(result.operations).toBeDefined();
    expect(wrapExec).toHaveBeenCalledWith(
      operations,
      "git status",
      "/work/project",
    );
    // wrapExec returned the same ops object (passthrough in this mock).
    expect(result.operations).toBe(operations);
  });

  it("returns undefined for user_bash when recording is disabled", () => {
    const { h, wrapExec } = setup("disabled");
    expect(h.get("user_bash")!(BASH_EVENT, CTX)).toBeUndefined();
    expect(wrapExec).not.toHaveBeenCalled();
  });

  it("returns undefined for user_bash before session_start", () => {
    const pi = makeExtensionApi();
    piAtuinHistory(pi, {
      createDeps: () => ({}) as HistoryRecorderDeps,
      createRecorder: () => makeRecorder("ready").recorder,
      createOperations: () => ({ exec: vi.fn() }) as never,
    });
    const h = handlers(pi);
    expect(h.get("user_bash")!(BASH_EVENT, CTX)).toBeUndefined();
  });

  it("closes the recorder on session_shutdown", () => {
    const { h, recorder } = setup("ready");
    h.get("session_shutdown")!({ type: "session_shutdown" }, CTX);
    expect(recorder.close).toHaveBeenCalledOnce();
    // After shutdown the session is cleared: user_bash falls through.
    expect(h.get("user_bash")!(BASH_EVENT, CTX)).toBeUndefined();
  });
});
