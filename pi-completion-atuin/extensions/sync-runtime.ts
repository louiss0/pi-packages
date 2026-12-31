import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  createNodeSyncServiceDeps,
  createSyncService,
  type SyncRunResult,
  type SyncService,
  type SyncServiceDeps,
} from "../shared/sync/service";

/** DI seam so entrypoint tests never touch the host or the filesystem. */
export interface AtuinSyncRuntimeDependencies {
  createDeps?: (overrides?: Partial<SyncServiceDeps>) => SyncServiceDeps;
  createService?: (deps: SyncServiceDeps) => SyncService;
}

export interface AtuinSyncRuntime {
  /** `/atuin:sync` handler body: manual sync + result notification. */
  syncNow(ctx: ExtensionContext): Promise<void>;
  /**
   * `session_start`: build the service, run startup reconciliation
   * (pending record-first materialization), and start the automatic-sync
   * poll. Safe to call again — the previous session's service is stopped
   * first, mirroring the recorder's rebind handling.
   */
  start(ctx: ExtensionContext): void;
  /** `session_shutdown`: stop the poll and close the service. */
  stop(): void;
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
 * Session-scoped Atuin sync runtime for the `atuin-history` entrypoint
 * (spec: picker, deletion, recording, and sync share one entrypoint).
 *
 * The service resolves config/auth/stores per call, so `start` only wires
 * the session lifecycle: startup reconciliation plus a poll that applies
 * upstream `should_sync` gating (`auto_sync`, `[sync].mode != off`, logged
 * in, `sync_frequency` elapsed) under a machine-wide data-dir lease.
 * Manual `/atuin:sync` bypasses the frequency gate, honors the configured
 * direction restrictions, and in `off` mode still uploads new local
 * records without downloading.
 */
export function createAtuinSyncRuntime(
  dependencies: AtuinSyncRuntimeDependencies = {},
): AtuinSyncRuntime {
  let service: SyncService | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;

  function stop(): void {
    if (poll !== undefined) {
      clearInterval(poll);
      poll = undefined;
    }
    service?.close();
    service = undefined;
  }

  return {
    async syncNow(ctx: ExtensionContext): Promise<void> {
      const active = service;
      if (active === undefined) {
        ctx.ui.notify("Atuin sync is not available in this session", "warning");
        return;
      }
      const result = await active.manualSync();
      notifySyncResult(ctx, result);
    },

    start(ctx: ExtensionContext): void {
      // A rebind or session switch can start a new session without an
      // intervening session_shutdown — release the previous handles first.
      stop();
      const deps = (dependencies.createDeps ?? createNodeSyncServiceDeps)({
        cwd: ctx.cwd,
        notify: (message, level) => ctx.ui.notify(message, level),
      });
      const active = (dependencies.createService ?? createSyncService)(deps);
      service = active;

      // Startup reconciliation: replay any record-first writes whose
      // plaintext materialization did not complete (crash recovery).
      void active.reconcile().then((result) => {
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
    },

    stop,
  };
}
