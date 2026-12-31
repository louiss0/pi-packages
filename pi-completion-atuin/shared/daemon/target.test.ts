import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { locateDaemonTransport, type DaemonLocateInput } from "./target";

const BASE: DaemonLocateInput = {
  isWindows: false,
  systemdSocket: false,
  tcpPort: 8889,
  pidfilePath: "/home/u/.atuin/data/atuin-daemon.pid",
  atuinHomeSet: false,
  env: {},
  homeDir: "/home/u",
  uid: 1000,
  exists: () => false,
  readText: () => undefined,
  pidAlive: () => false,
  socketInUse: () => Promise.resolve(false),
};

function input(overrides: Partial<DaemonLocateInput>): DaemonLocateInput {
  return { ...BASE, ...overrides };
}

// `daemonSocketCandidates` builds paths with `node:path.join`, so expected
// values must be joined the same way on every platform.
const TMP_SOCKET = join("/tmp", "atuin-1000", "atuin.sock");

describe("locateDaemonTransport", () => {
  it("uses TCP on Windows regardless of socket settings", async () => {
    const result = await locateDaemonTransport(
      input({
        isWindows: true,
        systemdSocket: true,
        configuredSocketPath: "/nowhere.sock",
        tcpPort: 9999,
      }),
    );
    expect(result).toEqual({
      ok: true,
      transport: { kind: "tcp", host: "127.0.0.1", port: 9999 },
    });
  });

  it("prefers the configured socket path alone", async () => {
    const result = await locateDaemonTransport(
      input({ configuredSocketPath: "/cfg/atuin.sock" }),
    );
    expect(result).toEqual({
      ok: true,
      transport: { kind: "unix", path: "/cfg/atuin.sock" },
    });
  });

  it("uses the first existing candidate when nothing is recorded", async () => {
    const legacy = join("/home/u/.local/share", "atuin", "atuin.sock");
    const result = await locateDaemonTransport(
      input({
        env: { XDG_DATA_HOME: "/home/u/.local/share" },
        exists: (path) => path === legacy,
      }),
    );
    expect(result).toEqual({
      ok: true,
      transport: { kind: "unix", path: legacy },
    });
  });

  it("falls back to the preferred candidate when none exist", async () => {
    const result = await locateDaemonTransport(input({}));
    expect(result).toEqual({
      ok: true,
      transport: { kind: "unix", path: TMP_SOCKET },
    });
  });

  it("uses the pidfile-recorded socket without ATUIN_HOME, even when stale", async () => {
    // Real v1 pidfiles encode paths with upstream's AutoOsString converter:
    // `{"Utf8": "…"}`, not a bare string (see parsePidfile).
    const pidfile =
      "4321\nv1\n" +
      JSON.stringify({
        version: "18.30.0",
        socket_path: { Utf8: "/recorded/atuin.sock" },
      });
    const result = await locateDaemonTransport(
      input({
        exists: (path) => path === BASE.pidfilePath,
        readText: (path) => (path === BASE.pidfilePath ? pidfile : undefined),
        pidAlive: () => false, // stale pidfile still wins without ATUIN_HOME
      }),
    );
    expect(result).toEqual({
      ok: true,
      transport: { kind: "unix", path: "/recorded/atuin.sock" },
    });
  });

  it("with ATUIN_HOME trusts the recorded socket only while the pid is live", async () => {
    const pidfile =
      "4321\nv1\n" +
      JSON.stringify({
        version: "18.30.0",
        socket_path: { Utf8: "/recorded/atuin.sock" },
      });
    const deps = {
      exists: (path: string) => path === BASE.pidfilePath,
      readText: (path: string) =>
        path === BASE.pidfilePath ? pidfile : undefined,
    };
    const live = await locateDaemonTransport(
      input({ ...deps, atuinHomeSet: true, pidAlive: () => true }),
    );
    expect(live).toEqual({
      ok: true,
      transport: { kind: "unix", path: "/recorded/atuin.sock" },
    });
    const stale = await locateDaemonTransport(
      input({ ...deps, atuinHomeSet: true, pidAlive: () => false }),
    );
    expect(stale).toEqual({
      ok: true,
      transport: { kind: "unix", path: TMP_SOCKET },
    });
  });

  it("with ATUIN_HOME refuses a live unrecorded socket at the preferred path", async () => {
    const result = await locateDaemonTransport(
      input({
        atuinHomeSet: true,
        exists: (path) => path === TMP_SOCKET,
        socketInUse: (path) => Promise.resolve(path === TMP_SOCKET),
      }),
    );
    expect(result).toEqual({
      ok: false,
      code: "daemon.no-address",
      detail: expect.stringContaining(TMP_SOCKET),
      path: TMP_SOCKET,
    });
  });

  it("with ATUIN_HOME proceeds past a stale (not in-use) socket file", async () => {
    const result = await locateDaemonTransport(
      input({
        atuinHomeSet: true,
        exists: (path) => path === TMP_SOCKET,
        socketInUse: () => Promise.resolve(false),
      }),
    );
    expect(result).toEqual({
      ok: true,
      transport: { kind: "unix", path: TMP_SOCKET },
    });
  });

  it("propagates socketInUse probe failures to the caller", async () => {
    // The production probe only ever resolves booleans; a rejecting dep is
    // a bug and should surface rather than be silently treated as free.
    await expect(
      locateDaemonTransport(
        input({
          atuinHomeSet: true,
          exists: (path) => path === TMP_SOCKET,
          socketInUse: () => Promise.reject(new Error("probe failed")),
        }),
      ),
    ).rejects.toThrow("probe failed");
  });

  it("systemd socket uses the first existing candidate without the pidfile", async () => {
    const runtime = join("/run/user/1000", "atuin.sock");
    const result = await locateDaemonTransport(
      input({
        systemdSocket: true,
        env: { XDG_RUNTIME_DIR: "/run/user/1000" },
        exists: (path) => path === runtime || path === BASE.pidfilePath,
        // A pidfile pointing elsewhere must be ignored for systemd.
        readText: (path) =>
          path === BASE.pidfilePath
            ? "1\nv1\n" +
              JSON.stringify({
                socket_path: { Utf8: "/recorded/atuin.sock" },
              })
            : undefined,
      }),
    );
    expect(result).toEqual({
      ok: true,
      transport: { kind: "unix", path: runtime },
    });
  });
});
