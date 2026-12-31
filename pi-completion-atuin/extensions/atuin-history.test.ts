import { describe, expect, it, vi } from "vitest";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { makeExtensionApi } from "../test/pi-mock";
import type {
  AgentExecutionRecorder,
  CreateAgentExecutionRecorderInput,
} from "../shared/history/agent-recorder";
import type {
  AgentCommandRecord,
  HistoryRecorder,
  HistoryRecorderDeps,
  HistoryRecordNotice,
  ShellExecOperations,
} from "../shared/history/recorder";
import type {
  SyncRunResult,
  SyncService,
  SyncServiceDeps,
} from "../shared/sync/service";
import type { PickerService } from "../shared/picker/service";
import piAtuinHistory, {
  type AtuinHistoryExtensionDependencies,
} from "./atuin-history";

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
  mode: "tui",
  ui: { notify: vi.fn() },
};

const BASH_EVENT = {
  type: "user_bash",
  command: "git status",
  excludeFromContext: false,
  cwd: "/work/project",
};

const TOOL_RESULT_EVENT = {
  type: "tool_result",
  toolCallId: "call-1",
  toolName: "bash",
  parentToolCallId: "parent-1",
  input: { command: "ls -la" },
  content: [],
  details: {},
  isError: false,
};

const TOOL_EXECUTION_END_EVENT = {
  type: "tool_execution_end",
  toolCallId: "call-1",
  toolName: "bash",
  parentToolCallId: "parent-1",
  result: { content: [], details: {} },
  isError: false,
  durationMs: 12,
};

function makeRecorder(status: "ready" | "disabled"): {
  recorder: HistoryRecorder;
  wrapExec: ReturnType<typeof vi.fn>;
  recordAgentExecution: ReturnType<typeof vi.fn>;
} {
  const wrapExec = vi.fn((ops: ShellExecOperations) => ops);
  const recordAgentExecution = vi.fn(
    (_input: AgentCommandRecord, _notify?: (n: HistoryRecordNotice) => void) =>
      undefined,
  );
  return {
    recorder: {
      status,
      detail: status === "disabled" ? "not logged in" : undefined,
      wrapExec,
      recordAgentExecution,
      close: vi.fn(),
    } as unknown as HistoryRecorder,
    wrapExec,
    recordAgentExecution,
  };
}

function makeAgentRecorder(): { agent: AgentExecutionRecorder } {
  const agent: AgentExecutionRecorder = {
    onToolExecutionStart: vi.fn(),
    onToolResult: vi.fn(),
    onToolExecutionEnd: vi.fn(),
    onAgentRunStart: vi.fn(),
    onAgentRunEnd: vi.fn(),
    close: vi.fn(),
  };
  return { agent };
}

function fakeSyncService(result: SyncRunResult = { status: "skipped" }): {
  service: SyncService;
  manualSync: ReturnType<typeof vi.fn>;
} {
  const manualSync = vi.fn(async () => result);
  const service: SyncService = {
    autoSyncTick: vi.fn(async () => ({ status: "skipped" }) as SyncRunResult),
    manualSync,
    reconcile: vi.fn(async () => ({ applied: 0, skipped: 0 })),
    close: vi.fn(),
  };
  return { service, manualSync };
}

/** Sync seams that keep session_start off the real filesystem/network. */
function syncDeps(service?: SyncService) {
  const fake = service ?? fakeSyncService().service;
  return {
    createDeps: () => ({}) as SyncServiceDeps,
    createService: () => fake,
    service: fake,
  };
}

function setup(status: "ready" | "disabled", ctx: unknown = CTX) {
  const pi = makeExtensionApi();
  const { recorder, wrapExec, recordAgentExecution } = makeRecorder(status);
  const operations = { exec: vi.fn() };
  const { agent } = makeAgentRecorder();
  const createDeps = vi.fn(
    (_overrides?: Partial<HistoryRecorderDeps>) =>
      ({ nowNs: () => 0n }) as HistoryRecorderDeps,
  );
  const createRecorder = vi.fn(() => recorder);
  const createOperations = vi.fn(() => operations as never);
  const createAgentRecorder = vi.fn(
    (_input: CreateAgentExecutionRecorderInput) => agent,
  );

  piAtuinHistory(pi, {
    createDeps,
    createRecorder,
    createOperations,
    createAgentRecorder,
    sync: syncDeps(),
  });
  const h = handlers(pi);

  // Simulate a session start.
  h.get("session_start")!({ type: "session_start" }, ctx);
  return {
    pi,
    h,
    ctx,
    recorder,
    agent,
    wrapExec,
    recordAgentExecution,
    operations,
    createDeps,
    createRecorder,
    createOperations,
    createAgentRecorder,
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

describe("piAtuinHistory — agent tool recording wiring", () => {
  it("creates the agent recorder with the session recorder and deps", () => {
    const { createAgentRecorder, recorder, createDeps } = setup("ready");
    expect(createAgentRecorder).toHaveBeenCalledOnce();
    const input = createAgentRecorder.mock.calls[0]![0] as {
      recorder: HistoryRecorder;
      nowNs: () => bigint;
      notify: (message: string, level: string) => void;
    };
    expect(input.recorder).toBe(recorder);
    expect(typeof input.nowNs).toBe("function");
    expect(typeof input.notify).toBe("function");
    // deps were built with the session cwd and a ui.notify bridge.
    expect(createDeps).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/work/project" }),
    );
  });

  it("forwards shell tool lifecycle events with the execution cwd", () => {
    const { h, agent } = setup("ready");
    h.get("tool_execution_start")!(
      { type: "tool_execution_start", toolCallId: "c1", toolName: "bash" },
      CTX,
    );
    h.get("tool_result")!(TOOL_RESULT_EVENT, CTX);
    h.get("tool_execution_end")!(TOOL_EXECUTION_END_EVENT, CTX);
    expect(agent.onToolExecutionStart).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: "c1", toolName: "bash" }),
    );
    expect(agent.onToolResult).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: "call-1",
        toolName: "bash",
        parentToolCallId: "parent-1",
      }),
    );
    expect(agent.onToolExecutionEnd).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: "call-1", durationMs: 12 }),
      "/work/project",
    );
  });

  it("forwards agent run boundaries for warning aggregation", () => {
    const { h, agent } = setup("ready");
    h.get("agent_start")!({ type: "agent_start" }, CTX);
    h.get("agent_end")!({ type: "agent_end", messages: [] }, CTX);
    expect(agent.onAgentRunStart).toHaveBeenCalledOnce();
    expect(agent.onAgentRunEnd).toHaveBeenCalledOnce();
  });

  it("ignores tool events before session_start", () => {
    const pi = makeExtensionApi();
    const { agent } = makeAgentRecorder();
    const createAgentRecorder = vi.fn(() => agent);
    piAtuinHistory(pi, {
      createDeps: () => ({}) as HistoryRecorderDeps,
      createRecorder: () => makeRecorder("ready").recorder,
      createOperations: () => ({ exec: vi.fn() }) as never,
      createAgentRecorder,
    });
    const h = handlers(pi);
    h.get("tool_execution_end")!(TOOL_EXECUTION_END_EVENT, CTX);
    h.get("agent_start")!({ type: "agent_start" }, CTX);
    expect(agent.onToolExecutionEnd).not.toHaveBeenCalled();
    expect(agent.onAgentRunStart).not.toHaveBeenCalled();
    expect(createAgentRecorder).not.toHaveBeenCalled();
  });

  it("delivers agent warnings through ui.notify in interactive mode", () => {
    const pi = makeExtensionApi();
    const { recorder } = makeRecorder("ready");
    const { agent } = makeAgentRecorder();
    const notifySpy = vi.fn();
    const interactiveCtx = {
      cwd: "/work/project",
      mode: "tui",
      ui: { notify: notifySpy },
    };
    let capturedNotify: ((m: string, l: string) => void) | undefined;
    piAtuinHistory(pi, {
      createDeps: () => ({}) as HistoryRecorderDeps,
      createRecorder: () => recorder,
      createOperations: () => ({ exec: vi.fn() }) as never,
      createAgentRecorder: (input) => {
        capturedNotify = input.notify as (m: string, l: string) => void;
        return agent;
      },
      sync: syncDeps(),
    });
    const h = handlers(pi);
    h.get("session_start")!({ type: "session_start" }, interactiveCtx);
    capturedNotify!("warn-one", "warning");
    expect(notifySpy).toHaveBeenCalledWith("warn-one", "warning");
  });

  it("routes agent warnings to stderr outside interactive mode", () => {
    const pi = makeExtensionApi();
    const { recorder } = makeRecorder("ready");
    const { agent } = makeAgentRecorder();
    const notifySpy = vi.fn();
    const stderrSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const printCtx = {
      cwd: "/work/project",
      mode: "print",
      ui: { notify: notifySpy },
    };
    let capturedNotify: ((m: string, l: string) => void) | undefined;
    piAtuinHistory(pi, {
      createDeps: () => ({}) as HistoryRecorderDeps,
      createRecorder: () => recorder,
      createOperations: () => ({ exec: vi.fn() }) as never,
      createAgentRecorder: (input) => {
        capturedNotify = input.notify as (m: string, l: string) => void;
        return agent;
      },
      sync: syncDeps(),
    });
    const h = handlers(pi);
    h.get("session_start")!({ type: "session_start" }, printCtx);
    capturedNotify!("warn-two", "warning");
    // Headless: ui.notify is a no-op/protocol surface — warnings go to
    // stderr so machine-readable stdout stays clean.
    expect(notifySpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalledWith("warning: warn-two");
  });

  it("routes rpc-mode agent warnings to stderr, never the protocol stream", () => {
    const pi = makeExtensionApi();
    const { recorder } = makeRecorder("ready");
    const { agent } = makeAgentRecorder();
    const notifySpy = vi.fn();
    const stderrSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const rpcCtx = {
      cwd: "/work/project",
      mode: "rpc",
      ui: { notify: notifySpy },
    };
    let capturedNotify: ((m: string, l: string) => void) | undefined;
    piAtuinHistory(pi, {
      createDeps: () => ({}) as HistoryRecorderDeps,
      createRecorder: () => recorder,
      createOperations: () => ({ exec: vi.fn() }) as never,
      createAgentRecorder: (input) => {
        capturedNotify = input.notify as (m: string, l: string) => void;
        return agent;
      },
      sync: syncDeps(),
    });
    const h = handlers(pi);
    h.get("session_start")!({ type: "session_start" }, rpcCtx);
    capturedNotify!("rpc warn", "warning");
    expect(notifySpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalledWith("warning: rpc warn");
  });

  it("routes recorder deps.notify through the same mode-aware notifier", () => {
    const pi = makeExtensionApi();
    const { recorder } = makeRecorder("ready");
    const { agent } = makeAgentRecorder();
    const notifySpy = vi.fn();
    const stderrSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const printCtx = {
      cwd: "/work/project",
      mode: "print",
      ui: { notify: notifySpy },
    };
    let depsNotify: ((m: string, l: string) => void) | undefined;
    piAtuinHistory(pi, {
      createDeps: (overrides) => {
        depsNotify = overrides?.notify as
          | ((m: string, l: string) => void)
          | undefined;
        return { nowNs: () => 0n } as HistoryRecorderDeps;
      },
      createRecorder: () => recorder,
      createOperations: () => ({ exec: vi.fn() }) as never,
      createAgentRecorder: () => agent,
      sync: syncDeps(),
    });
    const h = handlers(pi);
    h.get("session_start")!({ type: "session_start" }, printCtx);
    expect(typeof depsNotify).toBe("function");
    depsNotify!("recorder warn", "warning");
    expect(notifySpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalledWith("warning: recorder warn");
  });

  it("closes the previous session's recorder and agent on a repeated session_start", () => {
    const pi = makeExtensionApi();
    const first = makeRecorder("ready");
    const second = makeRecorder("ready");
    const agents = [makeAgentRecorder().agent, makeAgentRecorder().agent];
    const recorders = [first.recorder, second.recorder];
    let agentCalls = 0;
    piAtuinHistory(pi, {
      createDeps: () => ({}) as HistoryRecorderDeps,
      createRecorder: () => recorders.shift()!,
      createOperations: () => ({ exec: vi.fn() }) as never,
      createAgentRecorder: () => agents[agentCalls++]!,
      sync: syncDeps(),
    });
    const h = handlers(pi);
    h.get("session_start")!({ type: "session_start" }, CTX);
    h.get("session_start")!({ type: "session_start" }, CTX);
    // The superseded session's handles are released — no leaked stores.
    expect(first.recorder.close).toHaveBeenCalledOnce();
    expect(agents[0]!.close).toHaveBeenCalledOnce();
    expect(second.recorder.close).not.toHaveBeenCalled();
    expect(agents[1]!.close).not.toHaveBeenCalled();
    // Events now route to the new session only.
    h.get("tool_execution_end")!(TOOL_EXECUTION_END_EVENT, CTX);
    expect(agents[0]!.onToolExecutionEnd).not.toHaveBeenCalled();
    expect(agents[1]!.onToolExecutionEnd).toHaveBeenCalledOnce();
  });

  it("closes the agent recorder and clears the session on shutdown", () => {
    const { h, agent, recorder } = setup("ready");
    h.get("session_shutdown")!({ type: "session_shutdown" }, CTX);
    expect(agent.close).toHaveBeenCalledOnce();
    expect(recorder.close).toHaveBeenCalledOnce();
    h.get("tool_execution_end")!(TOOL_EXECUTION_END_EVENT, CTX);
    expect(agent.onToolExecutionEnd).not.toHaveBeenCalled();
  });
});

describe("piAtuinHistory — picker and sync commands", () => {
  function commandDef(
    pi: ExtensionAPI,
    name: string,
  ): { handler: (args: string, ctx: unknown) => Promise<void> } {
    const call = (
      pi.registerCommand as ReturnType<typeof vi.fn>
    ).mock.calls.find(([commandName]) => commandName === name);
    expect(call, `command ${name} registered`).toBeDefined();
    return call![1] as {
      handler: (args: string, ctx: unknown) => Promise<void>;
    };
  }

  function baseDeps(
    overrides: Partial<AtuinHistoryExtensionDependencies> = {},
  ): AtuinHistoryExtensionDependencies {
    return {
      createDeps: () => ({}) as HistoryRecorderDeps,
      createRecorder: () => makeRecorder("disabled").recorder,
      createOperations: () => ({ exec: vi.fn() }) as never,
      createAgentRecorder: () => makeAgentRecorder().agent,
      sync: syncDeps(),
      ...overrides,
    };
  }

  it("registers /atuin:history and /atuin:sync next to alt+h", () => {
    const pi = makeExtensionApi();
    piAtuinHistory(pi, baseDeps());
    const names = (
      pi.registerCommand as ReturnType<typeof vi.fn>
    ).mock.calls.map((call) => call[0]);
    expect(names).toContain("atuin:history");
    expect(names).toContain("atuin:sync");
    const shortcuts = (pi.registerShortcut as ReturnType<typeof vi.fn>).mock
      .calls;
    expect(shortcuts.map((call) => call[0])).toContain("alt+h");
  });

  it("/atuin:history opens the picker through the shared controller", async () => {
    const pi = makeExtensionApi();
    const open = vi.fn(async () => null);
    const service: PickerService = {
      status: "ready",
      ignoredFilterModes: [],
      open,
      close: vi.fn(),
    };
    piAtuinHistory(
      pi,
      baseDeps({
        picker: {
          readSetting: () => "auto",
          createDeps: () => ({}) as never,
          createService: () => service,
        },
      }),
    );
    const ctx = {
      cwd: "/work/project",
      mode: "tui",
      ui: {
        notify: vi.fn(),
        getEditorText: () => "",
        setEditorText: vi.fn(),
      },
    };
    await commandDef(pi, "atuin:history").handler("", ctx);
    expect(open).toHaveBeenCalledOnce();
  });

  it("/atuin:sync runs a manual sync through the session service", async () => {
    const pi = makeExtensionApi();
    const { service, manualSync } = fakeSyncService({
      status: "synced",
      uploaded: 1,
      downloaded: 0,
    });
    const notify = vi.fn();
    const ctx = {
      cwd: "/tmp",
      mode: "tui",
      ui: { notify },
    };
    piAtuinHistory(pi, baseDeps({ sync: syncDeps(service) }));
    const h = handlers(pi);
    h.get("session_start")!({ type: "session_start" }, ctx);

    await commandDef(pi, "atuin:sync").handler("", ctx);
    expect(manualSync).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("uploaded 1"),
      "info",
    );

    h.get("session_shutdown")!({ type: "session_shutdown" }, ctx);
    expect(service.close).toHaveBeenCalledOnce();
  });

  it("/atuin:sync reports unavailable before session_start", async () => {
    const pi = makeExtensionApi();
    piAtuinHistory(pi, baseDeps());
    const notify = vi.fn();
    await commandDef(pi, "atuin:sync").handler("", {
      cwd: "/tmp",
      mode: "tui",
      ui: { notify },
    });
    expect(notify).toHaveBeenCalledWith(
      "Atuin sync is not available in this session",
      "warning",
    );
  });
});
