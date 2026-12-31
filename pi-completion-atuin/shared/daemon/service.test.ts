import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { startMockDaemon } from "../../test/mock-atuin-daemon";
import type { DaemonWireFactory } from "./client";
import { createGrpcWireFactory } from "./client";
import {
  createNodeDaemonIpcDeps,
  probeDaemonIpc,
  unixSocketInUse,
  type DaemonIpcDeps,
} from "./service";

const TEST_ROOT = resolve("atuin-daemon-test");
const CFG_DIR = resolve(TEST_ROOT, "cfg");
const HOME_DIR = resolve(TEST_ROOT, "home");
// `daemonSocketCandidates` joins with `node:path` — match its separators.
const PREFERRED_SOCKET = join("/tmp", "atuin-1000", "atuin.sock");

function makeDeps(overrides: Partial<DaemonIpcDeps> = {}): DaemonIpcDeps {
  return {
    env: {},
    homeDir: HOME_DIR,
    cwd: resolve(TEST_ROOT, "cwd"),
    exists: () => false,
    readText: () => undefined,
    pidAlive: () => false,
    uid: 1000,
    isWindows: false,
    socketInUse: () => Promise.resolve(false),
    ...overrides,
  };
}

/** Real grpc-js clients to a mock daemon's TCP port, ignoring the transport. */
function tcpWireFactory(port: number): DaemonWireFactory {
  const factory = createGrpcWireFactory();
  return () => factory({ kind: "tcp", host: "127.0.0.1", port });
}

describe("probeDaemonIpc", () => {
  it("verifies a running daemon over an injected wire factory", async () => {
    const daemon = await startMockDaemon({ build: "18.30.0+abc123" });
    try {
      const result = await probeDaemonIpc(makeDeps(), {
        wireFactory: tcpWireFactory(daemon.port),
        handshakeTimeoutMs: 2_000,
      });
      expect(result.kind).toBe("verified");
      if (result.kind !== "verified") {
        throw new Error("unreachable");
      }
      expect(result.session.info.build).toBe("18.30.0+abc123");
      expect(result.daemonEnabled).toBe(false);
      // Unix locate with empty env: preferred $TMPDIR/atuin-$UID path.
      expect(result.transport).toEqual({
        kind: "unix",
        path: PREFERRED_SOCKET,
      });
      result.session.close();
    } finally {
      await daemon.close();
    }
  });

  it("end-to-end on Windows: config tcp_port + real grpc factory", async () => {
    const daemon = await startMockDaemon({
      build: "18.30.0+feed",
      version: "18.30.0",
    });
    const configFile = resolve(CFG_DIR, "config.toml");
    try {
      const result = await probeDaemonIpc(
        makeDeps({
          isWindows: true,
          env: { ATUIN_CONFIG_DIR: CFG_DIR },
          exists: (path) => path === configFile,
          readText: (path) =>
            path === configFile
              ? `[daemon]\nenabled = true\ntcp_port = ${daemon.port}\n`
              : undefined,
        }),
        { handshakeTimeoutMs: 2_000 },
      );
      expect(result.kind).toBe("verified");
      if (result.kind !== "verified") {
        throw new Error("unreachable");
      }
      expect(result.transport).toEqual({
        kind: "tcp",
        host: "127.0.0.1",
        port: daemon.port,
      });
      expect(result.daemonEnabled).toBe(true);
      expect(result.session.info.build).toBe("18.30.0+feed");
      result.session.close();
    } finally {
      await daemon.close();
    }
  });

  it("reports not-running when nothing listens", async () => {
    const probe = await startMockDaemon({ build: "18.30.0+x" });
    const deadPort = probe.port;
    await probe.close();
    const configFile = resolve(CFG_DIR, "config.toml");
    const result = await probeDaemonIpc(
      makeDeps({
        isWindows: true,
        env: { ATUIN_CONFIG_DIR: CFG_DIR },
        exists: (path) => path === configFile,
        readText: (path) =>
          path === configFile
            ? `[daemon]\ntcp_port = ${deadPort}\n`
            : undefined,
      }),
      { handshakeTimeoutMs: 1_000 },
    );
    expect(result.kind).toBe("not-running");
  });

  it("reports unsupported for a daemon outside the pinned line", async () => {
    const daemon = await startMockDaemon({ build: "17.0.0+old" });
    try {
      const result = await probeDaemonIpc(makeDeps(), {
        wireFactory: tcpWireFactory(daemon.port),
        handshakeTimeoutMs: 2_000,
      });
      expect(result.kind).toBe("unsupported");
      if (result.kind === "unsupported") {
        expect(result.daemonBuild).toBe("17.0.0+old");
      }
    } finally {
      await daemon.close();
    }
  });

  it("reports no-address when ATUIN_HOME guards a live foreign socket", async () => {
    const socketPath = PREFERRED_SOCKET;
    const result = await probeDaemonIpc(
      makeDeps({
        env: { ATUIN_HOME: resolve(TEST_ROOT, "profile") },
        exists: (path) => path === socketPath,
        socketInUse: () => Promise.resolve(true),
      }),
      // The wire factory must not be reached.
      {
        wireFactory: () =>
          Promise.reject(new Error("wire factory should not be called")),
      },
    );
    expect(result.kind).toBe("no-address");
    if (result.kind === "no-address") {
      expect(result.path).toBe(socketPath);
    }
  });

  it("reports unreachable when the wire factory fails", async () => {
    const result = await probeDaemonIpc(makeDeps(), {
      wireFactory: () => Promise.reject(new Error("proto load failed")),
    });
    expect(result.kind).toBe("unreachable");
  });

  it("reports unreachable for a non-gRPC listener", async () => {
    const { createServer } = await import("node:net");
    // grpc-js may keep accepted sockets open briefly after the clients
    // close; track them so cleanup can force server.close to complete.
    const sockets = new Set<import("node:net").Socket>();
    const listener = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on("data", () => {
        // Accept-and-discard: the fake peer never sends.
      });
    });
    await new Promise<void>((resolve) =>
      listener.listen(0, "127.0.0.1", resolve),
    );
    const address = listener.address();
    const port =
      typeof address === "object" && address !== null ? address.port : 0;
    try {
      const result = await probeDaemonIpc(makeDeps(), {
        wireFactory: tcpWireFactory(port),
        handshakeTimeoutMs: 300,
      });
      expect(result.kind).toBe("unreachable");
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  });
});

describe("unixSocketInUse", () => {
  it("is false for a path that does not exist", async () => {
    await expect(
      unixSocketInUse(resolve(TEST_ROOT, "missing", "atuin.sock")),
    ).resolves.toBe(false);
  });
});

describe("createNodeDaemonIpcDeps", () => {
  it("wires real host dependencies", () => {
    const deps = createNodeDaemonIpcDeps();
    expect(deps.isWindows).toBe(process.platform === "win32");
    expect(typeof deps.exists).toBe("function");
    expect(typeof deps.socketInUse).toBe("function");
  });
});
