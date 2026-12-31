/**
 * Pi-free agent shell-execution recorder for Atuin history (issue #60).
 *
 * Correlates Pi's tool lifecycle events into `HistoryRecorder
 * .recordAgentExecution` calls so every executed `bash`/`powershell` tool
 * call — including nested calls carrying `parentToolCallId` — lands in
 * Atuin history with agent attribution (`author = "pi"`,
 * `author_kind = agent`, real shell family and cwd, no inferred intent).
 *
 * Correlation contract (verified against pi-coding-agent 1.8.0):
 *
 *   - `tool_execution_start` supplies the observed start timestamp;
 *   - `tool_result` supplies the FINAL input (`input.command`) — the last
 *     point where tool-call handlers have finished mutating arguments;
 *   - `tool_execution_end` supplies `result` (for `exit_code` inside
 *     `structuredContent`) and `durationMs`.
 *
 * `tool_result` always precedes `tool_execution_end` for a call that ran
 * (the `afterToolCall` hook fires inside `finalizeExecutedToolCall`, before
 * the end event is emitted — for top-level and nested calls alike).
 *
 * Recording rules:
 *
 *   - `durationMs` absent (or not a finite non-negative number) means the
 *     tool never ran — blocked, validation-failed, unknown, or aborted
 *     before `execute()`: nothing is recorded and pending state is dropped.
 *   - A `tool_execution_end` with no observed `tool_result` cannot produce
 *     a command and records nothing.
 *   - An executed call whose exit code is not observable (thrown error,
 *     abort, timeout — no `structuredContent.exit_code`) records the
 *     upstream unknown-exit sentinel `-1` via `exitCode: null`.
 *   - Non-shell tools are ignored entirely; nothing is inferred from them.
 *
 * Warnings: the recorder reports content-free `HistoryRecordNotice`s which
 * this module aggregates into ONE redacted warning per agent run
 * (`agent_start`..`agent_end`). Notices outside a run pass through
 * immediately. Messages never contain command text, secrets, or matched
 * patterns; delivery itself is the caller's concern (the entrypoint gates
 * it to interactive mode so headless/print/RPC output stays clean).
 */

import { EXTENSION_NAME } from "../state/types";
import type {
  AgentCommandRecord,
  HistoryRecorder,
  HistoryRecordNotice,
  RecorderNotifyLevel,
} from "./recorder";

// ---------------------------------------------------------------------------
// Pi-free event signals (structural mirrors of the extension events)
// ---------------------------------------------------------------------------

/** `tool_execution_start` — observed start of a tool call. */
export interface AgentToolExecutionStartSignal {
  toolCallId: string;
  toolName: string;
  /** Set for calls another tool made via `ctx.executeTool()`. */
  parentToolCallId?: string;
}

/** `tool_result` — the finalized result; `input` is the final arguments. */
export interface AgentToolResultSignal {
  toolCallId: string;
  toolName: string;
  input: unknown;
  /** Set for calls another tool made via `ctx.executeTool()`. */
  parentToolCallId?: string;
}

/** `tool_execution_end` — `durationMs` absent means the tool did not run. */
export interface AgentToolExecutionEndSignal {
  toolCallId: string;
  toolName: string;
  result: unknown;
  isError: boolean;
  durationMs?: number;
  /** Set for calls another tool made via `ctx.executeTool()`. */
  parentToolCallId?: string;
}

// ---------------------------------------------------------------------------
// Recorder
// ---------------------------------------------------------------------------

export interface CreateAgentExecutionRecorderInput {
  /** The session history recorder (user + agent share one write path). */
  recorder: HistoryRecorder;
  /** Wall clock in unix nanoseconds (same source as the recorder). */
  nowNs(): bigint;
  /** Redacted warning sink; typically gated to interactive mode. */
  notify(message: string, level: RecorderNotifyLevel): void;
}

export interface AgentExecutionRecorder {
  onToolExecutionStart(event: AgentToolExecutionStartSignal): void;
  onToolResult(event: AgentToolResultSignal): void;
  /** `cwd` is the real execution cwd (`ctx.cwd` at event time). */
  onToolExecutionEnd(event: AgentToolExecutionEndSignal, cwd: string): void;
  /** Agent run boundary: start/stop per-run warning aggregation. */
  onAgentRunStart(): void;
  onAgentRunEnd(): void;
  /** Drop all pending state; safe to call repeatedly. */
  close(): void;
}

const NANOS_PER_MS = 1_000_000n;

/** Pi shell tool name → recorded `shell` family. Anything else: ignored. */
const SHELL_FAMILIES: Readonly<Record<string, string>> = {
  bash: "bash",
  powershell: "powershell",
};

function shellFamily(toolName: string): string | undefined {
  return SHELL_FAMILIES[toolName];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Final `input.command` must be a string; anything else cannot record. */
function commandFromInput(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const command = input["command"];
  return typeof command === "string" ? command : undefined;
}

/**
 * The observed exit code lives in the tool result's `structuredContent`
 * (`exit_code` in the shared bash/powershell output schema). Absent or
 * non-integer → `null` → the recorder stores the `-1` unknown sentinel;
 * a fabricated code is never invented.
 */
function exitCodeFromResult(result: unknown): number | null {
  if (!isRecord(result)) return null;
  const structured = result["structuredContent"];
  if (!isRecord(structured)) return null;
  const code = structured["exit_code"];
  return typeof code === "number" && Number.isInteger(code) ? code : null;
}

/**
 * `durationMs` absent means the tool did not run. Anything that is not a
 * finite non-negative number is treated the same way — never recorded.
 */
function durationNsOf(durationMs: number | undefined): bigint | undefined {
  if (
    typeof durationMs !== "number" ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  ) {
    return undefined;
  }
  return BigInt(Math.round(durationMs)) * NANOS_PER_MS;
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Stable, content-free label for one notice inside the run summary. */
function noticeLabel(notice: HistoryRecordNotice): string {
  return notice.kind === "filtered"
    ? `filtered${notice.reason !== null ? `:${notice.reason}` : ""}`
    : "error";
}

/**
 * Create the session-scoped agent execution recorder. All host behavior is
 * injected: the shared `HistoryRecorder` owns the actual write path, `nowNs`
 * timestamps observations, and `notify` delivers the aggregated warnings.
 */
export function createAgentExecutionRecorder(
  input: CreateAgentExecutionRecorderInput,
): AgentExecutionRecorder {
  const { recorder } = input;

  let closed = false;
  /** toolCallId → observed `tool_execution_start` timestamp. */
  const starts = new Map<string, bigint>();
  /** toolCallId → final command text from `tool_result`. */
  const results = new Map<string, string>();
  /** Whether an agent run is open (warning aggregation window). */
  let runActive = false;
  /** Aggregated notice counts for the open run, keyed by `noticeLabel`. */
  const noticeCounts = new Map<string, number>();

  function ready(): boolean {
    return !closed && recorder.status === "ready";
  }

  function emit(message: string, level: RecorderNotifyLevel): void {
    try {
      input.notify(message, level);
    } catch {
      /* warnings are best-effort; never break recording */
    }
  }

  /** Single-notice rendering for warnings outside an agent run. */
  function emitSingle(notice: HistoryRecordNotice): void {
    if (notice.kind === "filtered") {
      emit(
        `${EXTENSION_NAME}: agent command not recorded — filtered${
          notice.reason !== null ? ` (${notice.reason})` : ""
        }`,
        "warning",
      );
    } else {
      emit(
        `${EXTENSION_NAME}: failed to record agent command history: ${notice.detail}`,
        "warning",
      );
    }
  }

  /** Emit the one aggregated warning for the finished run, if any. */
  function flushNotices(): void {
    if (noticeCounts.size === 0) return;
    let total = 0;
    for (const count of noticeCounts.values()) total += count;
    const parts = [...noticeCounts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([label, count]) => (count === 1 ? label : `${label}×${count}`));
    noticeCounts.clear();
    emit(
      `${EXTENSION_NAME}: ${total} agent command(s) not recorded (${parts.join(
        ", ",
      )})`,
      "warning",
    );
  }

  /**
   * Notice sink handed to `recordAgentExecution`: inside an agent run the
   * notice is counted toward the single end-of-run warning; outside a run
   * it is rendered and delivered immediately.
   */
  function report(notice: HistoryRecordNotice): void {
    if (closed) return;
    if (!runActive) {
      emitSingle(notice);
      return;
    }
    const label = noticeLabel(notice);
    noticeCounts.set(label, (noticeCounts.get(label) ?? 0) + 1);
  }

  function onToolExecutionStart(event: AgentToolExecutionStartSignal): void {
    if (!ready() || shellFamily(event.toolName) === undefined) return;
    starts.set(event.toolCallId, input.nowNs());
  }

  function onToolResult(event: AgentToolResultSignal): void {
    if (!ready() || shellFamily(event.toolName) === undefined) return;
    const command = commandFromInput(event.input);
    if (command === undefined) {
      // No usable final input: the end event will find nothing to record.
      results.delete(event.toolCallId);
      return;
    }
    results.set(event.toolCallId, command);
  }

  function onToolExecutionEnd(
    event: AgentToolExecutionEndSignal,
    cwd: string,
  ): void {
    const family = shellFamily(event.toolName);
    if (closed || family === undefined) return;

    // Always consume pending state for this call, recorded or not.
    const startedAtNs = starts.get(event.toolCallId);
    starts.delete(event.toolCallId);
    const command = results.get(event.toolCallId);
    results.delete(event.toolCallId);

    if (!ready() || command === undefined) return;

    const durationNs = durationNsOf(event.durationMs);
    if (durationNs === undefined) {
      // `durationMs` absent: blocked, failed validation, unknown tool, or
      // aborted before `execute()` — the tool did not run; record nothing.
      return;
    }

    const endedAtNs = input.nowNs();
    // Timestamp is the observed execution start; without a start event,
    // derive it from the Pi-measured duration (clamped at the epoch).
    const derived =
      startedAtNs ??
      (endedAtNs - durationNs < 0n ? 0n : endedAtNs - durationNs);
    const record: AgentCommandRecord = {
      command,
      cwd,
      shell: family,
      timestampNs: derived < 0n ? 0n : derived,
      durationNs,
      exitCode: exitCodeFromResult(event.result),
    };
    try {
      recorder.recordAgentExecution(record, report);
    } catch (error) {
      report({ kind: "error", detail: errorDetail(error) });
    }
  }

  function onAgentRunStart(): void {
    if (closed) return;
    // Defensive: a missed agent_end must not merge two runs' warnings.
    flushNotices();
    runActive = true;
  }

  function onAgentRunEnd(): void {
    if (closed) return;
    runActive = false;
    flushNotices();
  }

  function close(): void {
    if (closed) return;
    closed = true;
    starts.clear();
    results.clear();
    runActive = false;
    // Pending counts are dropped silently: teardown must not notify through
    // a possibly-stale UI context.
    noticeCounts.clear();
  }

  return {
    onToolExecutionStart,
    onToolResult,
    onToolExecutionEnd,
    onAgentRunStart,
    onAgentRunEnd,
    close,
  };
}
