import type { SettingDefinition } from "@juanibiapina/pi-extension-settings";
import {
  createLocalBashOperations,
  type BashOperations,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

import {
  createAgentExecutionRecorder,
  type AgentExecutionRecorder,
  type CreateAgentExecutionRecorderInput,
} from "../shared/history/agent-recorder";
import {
  createHistoryRecorder,
  createNodeHistoryRecorderDeps,
  type HistoryRecorder,
  type HistoryRecorderDeps,
} from "../shared/history/recorder";
import { ATUIN_EXTENSION_SETTING_DEFINITIONS } from "../shared/settings";
import { EXTENSION_NAME } from "../shared/state/types";
import {
  createAtuinHistoryPickerController,
  type AtuinHistoryPickerDependencies,
} from "./history-picker";
import { createSessionNotifier } from "./session-notify";
import {
  createAtuinSyncRuntime,
  type AtuinSyncRuntimeDependencies,
} from "./sync-runtime";

const HISTORY_COMMAND_NAME = "atuin:history";
const SYNC_COMMAND_NAME = "atuin:sync";

/** DI seam so entrypoint tests never touch the host or the filesystem. */
export interface AtuinHistoryExtensionDependencies {
  createDeps?: (
    overrides?: Partial<HistoryRecorderDeps>,
  ) => HistoryRecorderDeps;
  createRecorder?: (input: { deps: HistoryRecorderDeps }) => HistoryRecorder;
  /** Pi's local bash backend; injectable for tests. */
  createOperations?: () => BashOperations;
  /** `alt+h`/`/atuin:history` picker seams (settings reader, service factory, overlay). */
  picker?: AtuinHistoryPickerDependencies;
  /** Agent tool-execution recorder; injectable for tests. */
  createAgentRecorder?: (
    input: CreateAgentExecutionRecorderInput,
  ) => AgentExecutionRecorder;
  /** `/atuin:sync` + auto-sync seams (service deps and factory). */
  sync?: AtuinSyncRuntimeDependencies;
}

interface ActiveSession {
  recorder: HistoryRecorder;
  operations: BashOperations;
  agent: AgentExecutionRecorder;
}

/**
 * Pi extension entrypoint for Atuin history recording.
 *
 * On `session_start` it resolves the recorder once (config inspection,
 * login/key gates, storage-filter compilation — all inside
 * `shared/history/recorder.ts`) plus the agent execution recorder. Two
 * recording surfaces share that one write path and one Atuin session:
 *
 * - `user_bash`: returns Pi's normal local `BashOperations` wrapped so the
 *   FINAL edited `!` command text is recorded after execution;
 * - `tool_execution_start`/`tool_result`/`tool_execution_end` (plus
 *   `agent_start`/`agent_end` for warning aggregation): records every
 *   executed bash/powershell tool call — nested `parentToolCallId` calls
 *   included — with agent attribution, in every Pi mode.
 *
 * The same entrypoint owns the history picker (`alt+h` and
 * `/atuin:history`) and Atuin sync (`/atuin:sync` plus the automatic-sync
 * poll), per the spec's entrypoint split.
 *
 * Recording is fully transparent and fail-open — filter drops and store
 * errors surface as redacted warnings (immediate for user commands, one
 * aggregated warning per agent run; `ui.notify` interactively, stderr in
 * headless modes so stdout stays machine-readable) and never touch
 * command or tool execution.
 */
export default function piAtuinHistory(
  pi: ExtensionAPI,
  dependencies: AtuinHistoryExtensionDependencies = {},
): void {
  // The registry overwrites per extension name, so every entrypoint must
  // emit the complete shared list — a partial list would drop settings.
  pi.events.emit("pi-extension-settings:register", {
    name: EXTENSION_NAME,
    settings: [...ATUIN_EXTENSION_SETTING_DEFINITIONS] as SettingDefinition[],
  });

  const pickerController = createAtuinHistoryPickerController(
    dependencies.picker ?? {},
  );
  const syncRuntime = createAtuinSyncRuntime(dependencies.sync ?? {});

  pi.registerShortcut("alt+h", {
    description: "Search Atuin shell history",
    handler: (ctx) => pickerController.open(ctx),
  });

  pi.registerCommand(HISTORY_COMMAND_NAME, {
    description: "Search Atuin shell history (same as alt+h)",
    handler: async (_args, ctx) => {
      await pickerController.open(ctx);
    },
  });

  pi.registerCommand(SYNC_COMMAND_NAME, {
    description:
      "Sync Atuin history records now (uploads and/or downloads per [sync] mode)",
    handler: async (_args, ctx) => {
      await syncRuntime.syncNow(ctx);
    },
  });

  let active: ActiveSession | undefined;

  pi.on("session_start", (_event, ctx) => {
    // A rebind or session switch can start a new session without an
    // intervening session_shutdown — release the previous session's
    // handles before replacing it so meta/record stores never leak.
    active?.agent.close();
    active?.recorder.close();
    active = undefined;

    // One notifier for both warning surfaces: interactive mode gets
    // ui.notify; headless modes (print/json/rpc) get stderr so machine-
    // readable stdout stays clean.
    const notify = createSessionNotifier(ctx);
    const deps = (dependencies.createDeps ?? createNodeHistoryRecorderDeps)({
      cwd: ctx.cwd,
      notify,
    });
    const recorder = (dependencies.createRecorder ?? createHistoryRecorder)({
      deps,
    });
    const operations = (
      dependencies.createOperations ?? createLocalBashOperations
    )();
    const agent = (
      dependencies.createAgentRecorder ?? createAgentExecutionRecorder
    )({
      recorder,
      nowNs: deps.nowNs,
      notify,
    });
    active = { recorder, operations, agent };
    syncRuntime.start(ctx);
  });

  pi.on("user_bash", (event) => {
    if (active === undefined || active.recorder.status !== "ready") {
      // No recorder (or recording gated off): fall through to Pi's default
      // local execution by returning undefined.
      return undefined;
    }
    return {
      operations: active.recorder.wrapExec(
        active.operations,
        event.command,
        event.cwd,
      ) as BashOperations,
    };
  });

  // -- agent shell tool recording -------------------------------------------
  // The shared recorder gates on login/key/filter state; these handlers
  // only adapt Pi events to the Pi-free tracker.

  pi.on("tool_execution_start", (event) => {
    active?.agent.onToolExecutionStart(event);
  });

  pi.on("tool_result", (event) => {
    active?.agent.onToolResult(event);
  });

  pi.on("tool_execution_end", (event, ctx) => {
    active?.agent.onToolExecutionEnd(event, ctx.cwd);
  });

  pi.on("agent_start", () => {
    active?.agent.onAgentRunStart();
  });

  pi.on("agent_end", () => {
    active?.agent.onAgentRunEnd();
  });

  pi.on("session_shutdown", () => {
    syncRuntime.stop();
    pickerController.close();
    active?.agent.close();
    active?.recorder.close();
    active = undefined;
  });
}
