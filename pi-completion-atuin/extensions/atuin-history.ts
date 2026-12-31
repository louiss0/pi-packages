import type { SettingDefinition } from "@juanibiapina/pi-extension-settings";
import {
  createLocalBashOperations,
  type BashOperations,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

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

/** DI seam so entrypoint tests never touch the host or the filesystem. */
export interface AtuinHistoryExtensionDependencies {
  createDeps?: (
    overrides?: Partial<HistoryRecorderDeps>,
  ) => HistoryRecorderDeps;
  createRecorder?: (input: { deps: HistoryRecorderDeps }) => HistoryRecorder;
  /** Pi's local bash backend; injectable for tests. */
  createOperations?: () => BashOperations;
  /** `alt+h` picker seams (settings reader, service factory, overlay). */
  picker?: AtuinHistoryPickerDependencies;
}

interface ActiveSession {
  recorder: HistoryRecorder;
  operations: BashOperations;
}

/**
 * Pi extension entrypoint for Atuin user shell-command recording.
 *
 * On `session_start` it resolves the recorder once (config inspection,
 * login/key gates, storage-filter compilation — all inside
 * `shared/history/recorder.ts`). On `user_bash` it returns Pi's normal
 * local `BashOperations` wrapped so the FINAL edited command text is
 * recorded after execution: encrypted record-first into `records.db`,
 * then plaintext materialization into `history.db`. Recording is fully
 * transparent and fail-open — filter drops and store errors surface as
 * redacted warnings and never touch shell execution.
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

  pi.registerShortcut("alt+h", {
    description: "Search Atuin shell history",
    handler: (ctx) => pickerController.open(ctx),
  });

  let active: ActiveSession | undefined;

  pi.on("session_start", (_event, ctx) => {
    const deps = (dependencies.createDeps ?? createNodeHistoryRecorderDeps)({
      cwd: ctx.cwd,
      notify: (message, level) => ctx.ui.notify(message, level),
    });
    const recorder = (dependencies.createRecorder ?? createHistoryRecorder)({
      deps,
    });
    const operations = (
      dependencies.createOperations ?? createLocalBashOperations
    )();
    active = { recorder, operations };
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

  pi.on("session_shutdown", () => {
    pickerController.close();
    active?.recorder.close();
    active = undefined;
  });
}
