/**
 * Daemon IPC probe — resolves the effective Atuin config, locates the
 * daemon transport (Unix socket candidates or Windows localhost TCP),
 * opens wire clients, and runs the build-verification handshake.
 *
 * The result is a discriminated union so callers can fail closed:
 * `verified` yields a ready `DaemonSession`; every other kind means no
 * verified pinned daemon is reachable and the reason is reported.
 */

import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";

import { inspectConfig } from "../state/config";
import { createNodeDeps, resolveAtuinConfigLocation } from "../state/inspect";
import type { AtuinConfigInspection } from "../state/types";
import {
  createDaemonSession,
  createGrpcWireFactory,
  verifyDaemonWire,
  type DaemonSession,
  type DaemonWireClients,
  type DaemonWireFactory,
} from "./client";
import { AtuinDaemonError } from "./errors";
import { locateDaemonTransport, type DaemonTransport } from "./target";

/** Host interactions the probe needs — a subset of `AtuinInspectDeps`. */
export interface DaemonIpcDeps {
  env: Record<string, string | undefined>;
  homeDir: string | undefined;
  cwd: string;
  exists: (path: string) => boolean;
  readText: (path: string) => string | undefined;
  pidAlive: (pid: number) => boolean;
  uid: number;
  isWindows: boolean;
  /** Unix-socket liveness probe used only by the `ATUIN_HOME` guard. */
  socketInUse?: (path: string) => Promise<boolean>;
}

export interface DaemonIpcOptions {
  /**
   * Wire-client factory; defaults to the grpc-js implementation. Tests
   * inject fakes or a real in-process grpc server.
   */
  wireFactory?: DaemonWireFactory;
  /** Verification `Status` deadline (default 2s, upstream probe timeout). */
  handshakeTimeoutMs?: number;
  /** Per-RPC deadline on the verified session (default 10s). */
  callTimeoutMs?: number;
}

export type DaemonProbeResult =
  | {
      kind: "verified";
      session: DaemonSession;
      transport: DaemonTransport;
      /** `[daemon] enabled` from the effective config. */
      daemonEnabled: boolean;
    }
  | { kind: "not-running"; detail: string }
  | { kind: "unsupported"; detail: string; daemonBuild?: string }
  | { kind: "unreachable"; detail: string }
  | { kind: "no-address"; detail: string; path?: string };

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 2_000;
const DEFAULT_CALL_TIMEOUT_MS = 10_000;

function daemonErrorResult(
  error: AtuinDaemonError,
): Exclude<DaemonProbeResult, { kind: "verified" }> {
  switch (error.code) {
    case "daemon.not-running":
      return { kind: "not-running", detail: error.message };
    case "daemon.unsupported":
      return {
        kind: "unsupported",
        detail: error.message,
        ...(error.daemonBuild !== undefined
          ? { daemonBuild: error.daemonBuild }
          : {}),
      };
    case "daemon.no-address":
      return { kind: "no-address", detail: error.message };
    default:
      return { kind: "unreachable", detail: error.message };
  }
}

/**
 * Probe for a running, verified pinned Atuin daemon. Never throws for
 * daemon-side conditions — inspect/config problems surface as
 * `unreachable`; only programming errors (e.g. a broken vendored proto)
 * propagate via the wire factory.
 */
export async function probeDaemonIpc(
  deps: DaemonIpcDeps,
  options: DaemonIpcOptions = {},
): Promise<DaemonProbeResult> {
  const location = resolveAtuinConfigLocation(deps);
  const pathCtx = {
    env: deps.env,
    homeDir: deps.homeDir,
    cwd: deps.cwd,
    exists: deps.exists,
  };
  const config: AtuinConfigInspection = inspectConfig({
    configFile: location.configFile,
    configDir: location.configDir,
    unconfiguredDataDir: location.unconfiguredDataDir,
    ctx: pathCtx,
    readText: deps.readText,
  });

  const locate = await locateDaemonTransport({
    isWindows: deps.isWindows,
    systemdSocket: config.daemonSystemdSocket,
    ...(config.daemonSocketPath !== undefined
      ? { configuredSocketPath: config.daemonSocketPath }
      : {}),
    tcpPort: config.daemonTcpPort,
    pidfilePath: config.daemonPidfilePath,
    atuinHomeSet: location.atuinHomeFromEnv,
    env: deps.env,
    homeDir: deps.homeDir,
    uid: deps.uid,
    exists: deps.exists,
    readText: deps.readText,
    pidAlive: deps.pidAlive,
    socketInUse: deps.socketInUse ?? (() => Promise.resolve(false)),
  });
  if (!locate.ok) {
    return {
      kind: "no-address",
      detail: locate.detail,
      ...(locate.path !== undefined ? { path: locate.path } : {}),
    };
  }

  const wireFactory = options.wireFactory ?? createGrpcWireFactory();
  let wire: DaemonWireClients | undefined;
  try {
    wire = await wireFactory(locate.transport);
  } catch (error) {
    wire?.close();
    return {
      kind: "unreachable",
      detail: `could not open daemon transport: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  try {
    const info = await verifyDaemonWire(wire, locate.transport, {
      handshakeTimeoutMs:
        options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
    });
    const session = createDaemonSession(wire, info, {
      callTimeoutMs: options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
    });
    return {
      kind: "verified",
      session,
      transport: locate.transport,
      daemonEnabled: config.daemonEnabled,
    };
  } catch (error) {
    wire.close();
    if (error instanceof AtuinDaemonError) {
      return daemonErrorResult(error);
    }
    return {
      kind: "unreachable",
      detail: `daemon verification failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Production deps
// ---------------------------------------------------------------------------

function readTextFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Whether a live listener accepts on a Unix socket path. Only a completed
 * connect counts as in-use; every error (including `ECONNREFUSED` for a
 * stale socket file) resolves `false`, matching upstream's
 * `socket_in_use` → `Ok(true)`-only refusal.
 */
export function unixSocketInUse(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path);
    const finish = (inUse: boolean) => {
      socket.destroy();
      resolve(inUse);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    // A socket that never answers the connect is not confirmed in-use; the
    // subsequent gRPC handshake reports the real failure.
    socket.setTimeout(1_000, () => finish(false));
  });
}

/** Real host dependencies for `probeDaemonIpc`. */
export function createNodeDaemonIpcDeps(
  overrides?: Partial<DaemonIpcDeps>,
): DaemonIpcDeps {
  const inspectDeps = createNodeDeps();
  return {
    env: inspectDeps.env,
    homeDir: inspectDeps.homeDir,
    cwd: inspectDeps.cwd,
    exists: (path) => existsSync(path),
    readText: readTextFile,
    pidAlive: inspectDeps.pidAlive,
    uid: inspectDeps.uid,
    isWindows: inspectDeps.isWindows,
    socketInUse: unixSocketInUse,
    ...overrides,
  };
}
