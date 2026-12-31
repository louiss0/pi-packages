/**
 * Test helpers: fake `DaemonSession`/`DaemonProbeResult` values for the
 * daemon mutation-routing seams (issue #68). For real-wire coverage use
 * `startMockDaemon` + `tcpWireFactory`/`wireFactory` injection instead —
 * these fakes only satisfy the `DaemonProbe`/`DaemonSession` shapes.
 */

import { vi } from "vitest";

import type { DaemonSession } from "../shared/daemon/client";
import type { DaemonProbeResult } from "../shared/daemon/service";

export interface FakeDaemonSession extends DaemonSession {
  deleteHistory: ReturnType<typeof vi.fn<DaemonSession["deleteHistory"]>>;
  rebuildIndex: ReturnType<typeof vi.fn<DaemonSession["rebuildIndex"]>>;
  close: ReturnType<typeof vi.fn<DaemonSession["close"]>>;
}

/** A verified-session stand-in; every RPC is a spy resolving success. */
export function fakeDaemonSession(
  overrides: Partial<FakeDaemonSession> = {},
): FakeDaemonSession {
  return {
    info: {
      build: "18.30.0+test",
      version: "18.30.0",
      healthy: true,
      pid: 4242,
      transport: { kind: "unix", path: "/tmp/atuin-test.sock" },
    },
    status: vi.fn<DaemonSession["status"]>(async () => ({
      healthy: true,
      version: "18.30.0",
      pid: 4242,
    })),
    startHistory: vi.fn<DaemonSession["startHistory"]>(async () => ({})),
    endHistory: vi.fn<DaemonSession["endHistory"]>(async () => ({
      recordIdx: 0,
    })),
    cancelHistory: vi.fn<DaemonSession["cancelHistory"]>(async () => undefined),
    deleteHistory: vi.fn<DaemonSession["deleteHistory"]>(async () => 1),
    loggedIn: vi.fn<DaemonSession["loggedIn"]>(async () => undefined),
    rebuildIndex: vi.fn<DaemonSession["rebuildIndex"]>(async () => undefined),
    close: vi.fn<DaemonSession["close"]>(() => undefined),
    ...overrides,
  };
}

/**
 * A `DaemonProbe` that always reports a verified daemon session (built
 * from `overrides`). Returns both the probe and the session so tests can
 * assert on the RPC spies and `close()`.
 */
export function verifiedDaemonProbe(
  overrides: Partial<FakeDaemonSession> = {},
): { probe: () => Promise<DaemonProbeResult>; session: FakeDaemonSession } {
  const session = fakeDaemonSession(overrides);
  return {
    session,
    probe: async () => ({
      kind: "verified",
      session,
      transport: session.info.transport,
      daemonEnabled: true,
    }),
  };
}

export function notRunningDaemonProbe(
  detail = "no daemon listener",
): () => Promise<DaemonProbeResult> {
  return async () => ({ kind: "not-running", detail });
}

export function unreachableDaemonProbe(
  detail = "connection refused",
): () => Promise<DaemonProbeResult> {
  return async () => ({ kind: "unreachable", detail });
}
