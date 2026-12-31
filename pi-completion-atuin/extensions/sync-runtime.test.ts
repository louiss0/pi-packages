import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import type { SyncRunResult, SyncService } from "../shared/sync/service";
import { createAtuinSyncRuntime } from "./sync-runtime";

function fakeService(result: SyncRunResult): SyncService {
  return {
    autoSyncTick: vi.fn(async () => ({ status: "skipped" }) as SyncRunResult),
    manualSync: vi.fn(async () => result),
    reconcile: vi.fn(async () => ({ applied: 0, skipped: 0 })),
    close: vi.fn(),
  };
}

function sessionCtx(notify: ReturnType<typeof vi.fn>) {
  return {
    cwd: "/tmp",
    ui: { notify },
  } as unknown as ExtensionContext;
}

function runtimeWith(service: SyncService) {
  return createAtuinSyncRuntime({
    createDeps: () => ({}) as never,
    createService: () => service,
  });
}

describe("createAtuinSyncRuntime", () => {
  it("syncNow before session start reports unavailability", async () => {
    const runtime = runtimeWith(fakeService({ status: "skipped" }));
    const notify = vi.fn();
    await runtime.syncNow(sessionCtx(notify));
    expect(notify).toHaveBeenCalledWith(
      "Atuin sync is not available in this session",
      "warning",
    );
  });

  it("manual sync reports synced and in-progress results", async () => {
    const service = fakeService({
      status: "synced",
      uploaded: 2,
      downloaded: 1,
      materialized: 1,
    });
    const runtime = runtimeWith(service);
    const notify = vi.fn();
    const ctx = sessionCtx(notify);
    runtime.start(ctx);

    await runtime.syncNow(ctx);
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("uploaded 2"),
      "info",
    );

    (service.manualSync as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: "in-progress",
    });
    await runtime.syncNow(ctx);
    expect(notify).toHaveBeenCalledWith(
      "Atuin sync is already in progress",
      "info",
    );
    runtime.stop();
  });

  it("reports sync failure as an error notification", async () => {
    const runtime = runtimeWith(
      fakeService({ status: "failed", reason: "wrong key" }),
    );
    const notify = vi.fn();
    const ctx = sessionCtx(notify);
    runtime.start(ctx);
    await runtime.syncNow(ctx);
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("wrong key"),
      "error",
    );
    runtime.stop();
  });

  it("notifies when startup reconciliation materializes records", async () => {
    const service = fakeService({ status: "skipped" });
    (service.reconcile as ReturnType<typeof vi.fn>).mockResolvedValue({
      applied: 3,
      skipped: 0,
    });
    const runtime = runtimeWith(service);
    const notify = vi.fn();
    runtime.start(sessionCtx(notify));
    // reconcile().then(...) is a microtask — flush it.
    await Promise.resolve();
    await Promise.resolve();
    expect(notify).toHaveBeenCalledWith(
      "Atuin reconciliation materialized 3 history record(s)",
      "info",
    );
    runtime.stop();
  });

  it("stop closes the service; a repeated start replaces it", async () => {
    const first = fakeService({ status: "skipped" });
    const second = fakeService({ status: "skipped" });
    const services = [first, second];
    const runtime = createAtuinSyncRuntime({
      createDeps: () => ({}) as never,
      createService: () => services.shift()!,
    });
    const ctx = sessionCtx(vi.fn());

    runtime.start(ctx);
    runtime.start(ctx);
    expect(first.close).toHaveBeenCalledOnce();

    runtime.stop();
    expect(second.close).toHaveBeenCalledOnce();
  });
});
