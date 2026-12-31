/**
 * Daemon transport location — a port of upstream's `AnyBackend::locate` +
 * `DaemonAddress::locate` (`crates/atuin-daemon/src/service/`, tag
 * v18.30.0).
 *
 * Upstream rules, mirrored here:
 *
 * - Windows: always `127.0.0.1:{daemon.tcp_port}`; the pidfile is ignored.
 * - `daemon.systemd_socket`: the first *existing* socket candidate (or the
 *   preferred one when none exist); the pidfile is not consulted because a
 *   socket-activated daemon does not record its path.
 * - Otherwise (the common "subproc" case):
 *   - without `ATUIN_HOME`: the pidfile-recorded socket path wins, else the
 *     first existing candidate, else the preferred candidate;
 *   - with `ATUIN_HOME`: the pidfile path is trusted only while its daemon
 *     is live; otherwise only the *preferred* candidate is used, and an
 *     existing live socket there is refused as possibly belonging to a
 *     different `ATUIN_HOME` profile.
 *
 * Approximation vs upstream: upstream reads the pidfile through its `.lock`
 * file and checks liveness via the pidfile lock; we read the pidfile
 * directly and approximate liveness with pid liveness (`pidAlive`), matching
 * what `inspectDaemon` already does for status.
 */

import { daemonSocketCandidates, parsePidfile } from "../state/inspect";

export type DaemonTransport =
  | { kind: "unix"; path: string }
  | { kind: "tcp"; host: "127.0.0.1"; port: number };

export type DaemonLocateResult =
  | { ok: true; transport: DaemonTransport }
  | {
      ok: false;
      code: "daemon.no-address";
      detail: string;
      /** The socket path that was refused, for diagnostics. */
      path?: string;
    };

export interface DaemonLocateInput {
  isWindows: boolean;
  /** `[daemon] systemd_socket` — socket-activated daemon, no pidfile path. */
  systemdSocket: boolean;
  /** `[daemon] socket_path`, when configured. */
  configuredSocketPath?: string;
  /** `[daemon] tcp_port` (Windows transport). */
  tcpPort: number;
  /** Resolved `daemon.pidfile_path`. */
  pidfilePath: string;
  /** `ATUIN_HOME` set to a nonempty absolute path (`atuin_home_is_set`). */
  atuinHomeSet: boolean;
  env: Record<string, string | undefined>;
  homeDir: string | undefined;
  uid: number;
  exists: (path: string) => boolean;
  readText: (path: string) => string | undefined;
  pidAlive: (pid: number) => boolean;
  /**
   * Whether a live listener accepts connections on a Unix socket path.
   * Only a confirmed live socket should return `true`; upstream ignores
   * probe errors (`socket_in_use` `Err`) and proceeds to the path.
   */
  socketInUse: (path: string) => Promise<boolean>;
}

/**
 * Resolve where a running daemon would listen, or refuse when the located
 * socket is provably in use by something that is not this profile's daemon.
 */
export async function locateDaemonTransport(
  input: DaemonLocateInput,
): Promise<DaemonLocateResult> {
  // Windows daemons always speak TCP on the configured port.
  if (input.isWindows) {
    return {
      ok: true,
      transport: { kind: "tcp", host: "127.0.0.1", port: input.tcpPort },
    };
  }

  const candidates = daemonSocketCandidates({
    ...(input.configuredSocketPath !== undefined
      ? { configuredSocketPath: input.configuredSocketPath }
      : {}),
    systemdSocket: input.systemdSocket,
    env: input.env,
    homeDir: input.homeDir,
    uid: input.uid,
  });
  const preferred = candidates[0];
  if (preferred === undefined) {
    // `potential_socket_paths` always yields at least one path upstream;
    // treat an empty list as unresolvable rather than guessing.
    return {
      ok: false,
      code: "daemon.no-address",
      detail: "no daemon socket path candidates",
    };
  }
  const existingPath = (): string =>
    candidates.find((candidate) => input.exists(candidate)) ?? preferred;

  // Socket-activated daemon: `DaemonAddress::existing` — first existing
  // candidate, no pidfile consult.
  if (input.systemdSocket) {
    return { ok: true, transport: { kind: "unix", path: existingPath() } };
  }

  const pidfileText = input.exists(input.pidfilePath)
    ? input.readText(input.pidfilePath)
    : undefined;
  const pidfileInfo =
    pidfileText !== undefined ? parsePidfile(pidfileText) : undefined;
  const recordedSocket = pidfileInfo?.socketPath;
  const pidfileLive =
    pidfileInfo !== undefined && input.pidAlive(pidfileInfo.pid);

  if (!input.atuinHomeSet) {
    const path = recordedSocket ?? existingPath();
    return { ok: true, transport: { kind: "unix", path } };
  }

  // `ATUIN_HOME` set: only a live pidfile's recorded socket is trusted.
  if (recordedSocket !== undefined && pidfileLive) {
    return { ok: true, transport: { kind: "unix", path: recordedSocket } };
  }

  // Otherwise only the preferred path, refused when a live foreign socket
  // already occupies it (upstream `LocateError::InUse`).
  if (input.exists(preferred) && (await input.socketInUse(preferred))) {
    return {
      ok: false,
      code: "daemon.no-address",
      detail: `daemon socket '${preferred}' is in use by another program`,
      path: preferred,
    };
  }
  return { ok: true, transport: { kind: "unix", path: preferred } };
}
