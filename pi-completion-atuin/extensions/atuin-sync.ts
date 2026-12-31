import type { SettingDefinition } from "@juanibiapina/pi-extension-settings";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  createNodeSyncServiceDeps,
  createSyncService,
  type SyncRunResult,
  type SyncService,
  type SyncServiceDeps,
} from "../shared/sync/service";
import { ATUIN_EXTENSION_SETTING_DEFINITIONS } from "../shared/settings";
import { EXTENSION_NAME } from "../shared/state/types";

const SYNC_COMMAND_NAME = "atuin:sync";

/** DI seam so entrypoint tests never touch the host or the filesystem. */
export interface AtuinSyncExtensionDependencies {
  createDeps?: (overrides?: Partial<SyncServiceDeps>) => SyncServiceDeps;
  createService?: (deps: SyncServiceDeps) => SyncService;
}

/** Poll cadence for the automatic-sync check (the frequency gate lives inside). */
const AUTO_SYNC_POLL_MS = 60_000;

function notifySyncResult(
  ctx: {
    ui: { notify(message: string, level?: "info" | "warning" | "error"): void };
  },
  result: SyncRunResult,
): void {
  switch (result.status) {
    case "synced": {
      const parts = [
        `uploaded ${result.uploaded ?? 0}`,
        `downloaded ${result.downloaded ?? 0}`,
      ];
      if ((result.materialized ?? 0) > 0) {
        parts.push(`materialized ${result.materialized} history record(s)`);
      }
      ctx.ui.notify(`Atuin sync complete: ${parts.join(", ")}`, "info");
      return;
    }
    case "in-progress":
      ctx.ui.notify("Atuin sync is already in progress", "info");
      return;
    case "skipped":
      // Automatic sync skips quietly; manual skips still surface the reason.
      if (result.reason !== undefined) {
        ctx.ui.notify(`Atuin sync skipped: ${result.reason}`, "info");
      }
      return;
    case "failed":
      ctx.ui.notify(
        `Atuin sync failed${result.reason !== undefined ? `: ${result.reason}` : ""}`,
        "error",
      );
      return;
  }
}

/**
 * Pi extension entrypoint for Atuin sync: `/atuin:sync` plus the automatic
 * sync loop.
 *
 * On `session_start` the service resolves config/auth/stores per call, runs
 * startup reconciliation (pending record-first materialization), and starts
 * a poll that applies upstream `should_sync` gating (`auto_sync`,
 * `[sync].mode != off`, logged in, `sync_frequency` elapsed) under a
 * machine-wide data-dir lease. Manual `/atuin:sync` bypasses the frequency
 * gate, honors the configured direction restrictions, and in `off` mode
 * still uploads new local records without downloading.
 */
export default function piAtuinSync(
  pi: ExtensionAPI,
  dependencies: AtuinSyncExtensionDependencies = {},
): void {
  // The registry overwrites per extension name, so every entrypoint must
  // emit the complete shared list — a partial list would drop settings.
  pi.events.emit("pi-extension-settings:register", {
    name: EXTENSION_NAME,
    settings: [...ATUIN_EXTENSION_SETTING_DEFINITIONS] as SettingDefinition[],
  });

  let service: SyncService | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;

  pi.registerCommand(SYNC_COMMAND_NAME, {
    description:
      "Sync Atuin history records now (uploads and/or downloads per [sync] mode)",
    handler: async (_args, ctx) => {
      const active = service;
      if (active === undefined) {
        ctx.ui.notify("Atuin sync is not available in this session", "warning");
        return;
      }
      const result = await active.manualSync();
      notifySyncResult(ctx, result);
    },
  });

  pi.on("session_start", (_event, ctx) => {
    const deps = (dependencies.createDeps ?? createNodeSyncServiceDeps)({
      cwd: ctx.cwd,
      notify: (message, level) => ctx.ui.notify(message, level),
    });
    service = (dependencies.createService ?? createSyncService)(deps);

    // Startup reconciliation: replay any record-first writes whose
    // plaintext materialization did not complete (crash recovery).
    void service.reconcile().then((result) => {
      if (result.applied > 0) {
        ctx.ui.notify(
          `Atuin reconciliation materialized ${result.applied} history record(s)`,
          "info",
        );
      }
    });

    poll = setInterval(() => {
      void service?.autoSyncTick().then((result) => {
        // Automatic sync skips quietly; surface failures only.
        if (result.status === "failed") {
          notifySyncResult(ctx, result);
        }
      });
    }, AUTO_SYNC_POLL_MS);
    // The poll must not keep the process alive on its own.
    poll.unref?.();
  });

  pi.on("session_shutdown", () => {
    if (poll !== undefined) {
      clearInterval(poll);
      poll = undefined;
    }
    service?.close();
    service = undefined;
  });
}
