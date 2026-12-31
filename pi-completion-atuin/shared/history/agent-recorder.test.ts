import { describe, expect, it, vi } from "vitest";

import {
  createAgentExecutionRecorder,
  type AgentExecutionRecorder,
} from "./agent-recorder";
import type {
  AgentCommandRecord,
  HistoryRecorder,
  HistoryRecordNotice,
  RecorderNotifyLevel,
} from "./recorder";

const START_NS = 1_700_000_000_000_000_000n;

interface CapturedRecord {
  input: AgentCommandRecord;
  notify: ((notice: HistoryRecordNotice) => void) | undefined;
}

function makeStubRecorder(status: "ready" | "disabled" = "ready"): {
  recorder: HistoryRecorder;
  records: CapturedRecord[];
} {
  const records: CapturedRecord[] = [];
  const recorder: HistoryRecorder = {
    status,
    ...(status === "disabled" ? { detail: "not logged in" } : {}),
    wrapExec: (ops) => ops,
    recordAgentExecution: (input, notify) => {
      records.push({ input, notify });
    },
    close: vi.fn(),
  };
  return { recorder, records };
}

interface Harness {
  agent: AgentExecutionRecorder;
  records: CapturedRecord[];
  notices: { message: string; level: RecorderNotifyLevel }[];
  setNow(ns: bigint): void;
}

function makeAgent(status: "ready" | "disabled" = "ready"): Harness {
  const { recorder, records } = makeStubRecorder(status);
  const notices: Harness["notices"] = [];
  let now = START_NS;
  const agent = createAgentExecutionRecorder({
    recorder,
    nowNs: () => now,
    notify: (message, level) => notices.push({ message, level }),
  });
  return {
    agent,
    records,
    notices,
    setNow: (ns) => {
      now = ns;
    },
  };
}

function bashResult(exitCode: number | null = 0): unknown {
  return exitCode === null
    ? { content: [{ type: "text", text: "boom" }], details: {} }
    : {
        content: [{ type: "text", text: "ok" }],
        details: {},
        structuredContent: {
          exit_code: exitCode,
          output: "",
          truncated: false,
        },
      };
}

function fireExecutedCall(
  agent: AgentExecutionRecorder,
  options: {
    toolCallId?: string;
    toolName?: string;
    command?: string;
    cwd?: string;
    durationMs?: number;
    result?: unknown;
    parentToolCallId?: string;
    skipResult?: boolean;
    skipStart?: boolean;
  } = {},
): void {
  const toolCallId = options.toolCallId ?? "call-1";
  const toolName = options.toolName ?? "bash";
  const parent =
    options.parentToolCallId === undefined
      ? {}
      : { parentToolCallId: options.parentToolCallId };
  if (options.skipStart !== true) {
    agent.onToolExecutionStart({ toolCallId, toolName, ...parent });
  }
  if (options.skipResult !== true) {
    agent.onToolResult({
      toolCallId,
      toolName,
      input: { command: options.command ?? "ls -la", timeout: 30 },
      ...parent,
    });
  }
  const end: Parameters<AgentExecutionRecorder["onToolExecutionEnd"]>[0] = {
    toolCallId,
    toolName,
    result: options.result ?? bashResult(0),
    isError: false,
    ...parent,
  };
  if (options.durationMs !== undefined) {
    end.durationMs = options.durationMs;
  }
  agent.onToolExecutionEnd(end, options.cwd ?? "/work/project");
}

describe("createAgentExecutionRecorder — correlation", () => {
  it("records a finished bash tool execution with agent timing", () => {
    const { agent, records, setNow } = makeAgent();
    setNow(START_NS);
    agent.onToolExecutionStart({ toolCallId: "c1", toolName: "bash" });
    setNow(START_NS + 500_000_000n);
    agent.onToolResult({
      toolCallId: "c1",
      toolName: "bash",
      input: { command: "git status", timeout: 10 },
    });
    setNow(START_NS + 2_000_000_000n);
    agent.onToolExecutionEnd(
      {
        toolCallId: "c1",
        toolName: "bash",
        result: bashResult(0),
        isError: false,
        durationMs: 1500,
      },
      "/work/project",
    );

    expect(records).toHaveLength(1);
    const rec = records[0]!.input;
    expect(rec.command).toBe("git status");
    expect(rec.cwd).toBe("/work/project");
    expect(rec.shell).toBe("bash");
    // timestamp is the observed execution start; duration is Pi-measured.
    expect(rec.timestampNs).toBe(START_NS);
    expect(rec.durationNs).toBe(1_500_000_000n);
    expect(rec.exitCode).toBe(0);
  });

  it("records powershell executions with the powershell shell family", () => {
    const { agent, records } = makeAgent();
    fireExecutedCall(agent, {
      toolName: "powershell",
      command: "Get-ChildItem",
      durationMs: 42,
      result: bashResult(0),
    });
    expect(records).toHaveLength(1);
    expect(records[0]!.input.shell).toBe("powershell");
    expect(records[0]!.input.command).toBe("Get-ChildItem");
  });

  it("records nested calls that carry parentToolCallId", () => {
    const { agent, records } = makeAgent();
    fireExecutedCall(agent, {
      toolCallId: "parent/1",
      parentToolCallId: "parent",
      command: "echo nested",
      durationMs: 10,
    });
    expect(records).toHaveLength(1);
    expect(records[0]!.input.command).toBe("echo nested");
  });

  it("correlates interleaved parallel calls by toolCallId", () => {
    const { agent, records } = makeAgent();
    agent.onToolExecutionStart({ toolCallId: "a", toolName: "bash" });
    agent.onToolExecutionStart({ toolCallId: "b", toolName: "bash" });
    agent.onToolResult({
      toolCallId: "a",
      toolName: "bash",
      input: { command: "cmd-a" },
    });
    agent.onToolResult({
      toolCallId: "b",
      toolName: "bash",
      input: { command: "cmd-b" },
    });
    agent.onToolExecutionEnd(
      {
        toolCallId: "b",
        toolName: "bash",
        result: bashResult(1),
        isError: true,
        durationMs: 20,
      },
      "/w",
    );
    agent.onToolExecutionEnd(
      {
        toolCallId: "a",
        toolName: "bash",
        result: bashResult(0),
        isError: false,
        durationMs: 30,
      },
      "/w",
    );
    expect(records.map((r) => r.input.command)).toEqual(["cmd-b", "cmd-a"]);
    expect(records[0]!.input.exitCode).toBe(1);
    expect(records[1]!.input.exitCode).toBe(0);
    expect(records[0]!.input.durationNs).toBe(20_000_000n);
    expect(records[1]!.input.durationNs).toBe(30_000_000n);
  });

  it("records nothing when durationMs is absent (blocked/never started)", () => {
    const { agent, records } = makeAgent();
    fireExecutedCall(agent, {
      command: "rm -rf /",
      result: { content: [{ type: "text", text: "blocked" }], details: {} },
      // no durationMs
    });
    expect(records).toHaveLength(0);
  });

  it("records nothing when the tool_result never arrived", () => {
    const { agent, records } = makeAgent();
    fireExecutedCall(agent, { skipResult: true, durationMs: 10 });
    expect(records).toHaveLength(0);
  });

  it("ignores non-shell tools entirely", () => {
    const { agent, records } = makeAgent();
    agent.onToolExecutionStart({ toolCallId: "r1", toolName: "read" });
    agent.onToolResult({
      toolCallId: "r1",
      toolName: "read",
      input: { path: "/etc/passwd" },
    });
    agent.onToolExecutionEnd(
      {
        toolCallId: "r1",
        toolName: "read",
        result: { content: [], details: {} },
        isError: false,
        durationMs: 5,
      },
      "/w",
    );
    agent.onToolExecutionStart({ toolCallId: "x1", toolName: "my_custom" });
    agent.onToolResult({
      toolCallId: "x1",
      toolName: "my_custom",
      input: { command: "not a shell" },
    });
    agent.onToolExecutionEnd(
      {
        toolCallId: "x1",
        toolName: "my_custom",
        result: { content: [], details: {} },
        isError: false,
        durationMs: 5,
      },
      "/w",
    );
    expect(records).toHaveLength(0);
  });

  it("uses exitCode null when no exit code is observable (unknown -> -1 downstream)", () => {
    const { agent, records } = makeAgent();
    fireExecutedCall(agent, {
      command: "sleep 100",
      durationMs: 5000,
      result: bashResult(null), // thrown/aborted: no structuredContent
    });
    expect(records).toHaveLength(1);
    expect(records[0]!.input.exitCode).toBeNull();
  });

  it("treats non-integer or non-numeric exit_code as unobserved", () => {
    const { agent, records } = makeAgent();
    fireExecutedCall(agent, {
      durationMs: 5,
      result: {
        content: [],
        details: {},
        structuredContent: { exit_code: "0" },
      },
    });
    expect(records[0]!.input.exitCode).toBeNull();
  });

  it("skips recording when the final input has no command string", () => {
    const { agent, records } = makeAgent();
    agent.onToolExecutionStart({ toolCallId: "c1", toolName: "bash" });
    agent.onToolResult({
      toolCallId: "c1",
      toolName: "bash",
      input: { timeout: 5 },
    });
    agent.onToolExecutionEnd(
      {
        toolCallId: "c1",
        toolName: "bash",
        result: bashResult(0),
        isError: false,
        durationMs: 5,
      },
      "/w",
    );
    expect(records).toHaveLength(0);
  });

  it("falls back to end-minus-duration when no start was observed", () => {
    const { agent, records, setNow } = makeAgent();
    setNow(START_NS + 9_000_000_000n);
    fireExecutedCall(agent, { skipStart: true, durationMs: 4000 });
    expect(records).toHaveLength(1);
    expect(records[0]!.input.timestampNs).toBe(START_NS + 5_000_000_000n);
    expect(records[0]!.input.durationNs).toBe(4_000_000_000n);
  });

  it("records nothing while the recorder is disabled", () => {
    const { agent, records } = makeAgent("disabled");
    fireExecutedCall(agent, { durationMs: 10 });
    expect(records).toHaveLength(0);
  });

  it("ignores everything after close()", () => {
    const { agent, records } = makeAgent();
    agent.close();
    fireExecutedCall(agent, { durationMs: 10 });
    expect(records).toHaveLength(0);
  });
});

describe("createAgentExecutionRecorder — warning aggregation", () => {
  it("aggregates drop/error notices into one warning per agent run", () => {
    const { agent, records, notices } = makeAgent();
    agent.onAgentRunStart();

    // Two filtered commands and one write failure inside one run.
    fireExecutedCall(agent, { toolCallId: "a", durationMs: 5 });
    fireExecutedCall(agent, { toolCallId: "b", durationMs: 5 });
    fireExecutedCall(agent, { toolCallId: "c", durationMs: 5 });
    expect(records).toHaveLength(3);
    records[0]!.notify?.({ kind: "filtered", reason: "secret" });
    records[1]!.notify?.({ kind: "filtered", reason: "history-filter" });
    records[2]!.notify?.({ kind: "error", detail: "disk on fire" });

    // Nothing emitted mid-run.
    expect(notices).toHaveLength(0);

    agent.onAgentRunEnd();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.level).toBe("warning");
    expect(notices[0]!.message).toContain("3");
    expect(notices[0]!.message).toContain("filtered:secret");
    expect(notices[0]!.message).toContain("filtered:history-filter");
    expect(notices[0]!.message).toContain("error");
    // Redaction: no command text, no error detail payload.
    expect(notices[0]!.message).not.toContain("ls -la");
    expect(notices[0]!.message).not.toContain("disk on fire");
  });

  it("emits a separate warning for each agent run", () => {
    const { agent, records, notices } = makeAgent();
    agent.onAgentRunStart();
    fireExecutedCall(agent, { toolCallId: "a", durationMs: 5 });
    records[0]!.notify?.({ kind: "filtered", reason: null });
    agent.onAgentRunEnd();

    agent.onAgentRunStart();
    fireExecutedCall(agent, { toolCallId: "b", durationMs: 5 });
    records[1]!.notify?.({ kind: "filtered", reason: "cwd-filter" });
    agent.onAgentRunEnd();

    expect(notices).toHaveLength(2);
    expect(notices[0]!.message).toContain("1");
    expect(notices[1]!.message).toContain("filtered:cwd-filter");
  });

  it("passes a lone out-of-run notice through immediately", () => {
    const { agent, records, notices } = makeAgent();
    fireExecutedCall(agent, { durationMs: 5 });
    records[0]!.notify?.({ kind: "filtered", reason: "secret" });
    expect(notices).toHaveLength(1);
    expect(notices[0]!.message).toContain("filtered");
    expect(notices[0]!.message).toContain("secret");
    expect(notices[0]!.message).not.toContain("ls -la");
  });

  it("does not warn when every command records cleanly", () => {
    const { agent, notices } = makeAgent();
    agent.onAgentRunStart();
    fireExecutedCall(agent, { durationMs: 5 });
    agent.onAgentRunEnd();
    expect(notices).toHaveLength(0);
  });
});
